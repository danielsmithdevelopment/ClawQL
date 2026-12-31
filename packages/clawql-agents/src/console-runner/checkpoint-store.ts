/**
 * Private storage for rewind checkpoints.
 *
 * A checkpoint holds the customer's untracked files, which may include secrets.
 * Its objects never enter the customer's own git object database, and no ref
 * for it exists there. They live in one bare repository per thread, in the
 * runner's data folder:
 *
 *   ~/.ClawQL/runner/checkpoint-stores/<sessionId>.git
 *
 * So `git gc`, `git prune` or `git repack` in the customer's checkout cannot
 * remove a checkpoint, and `git push --mirror`, `git log --all` or a clone of
 * that checkout cannot show one. The store holds every file of each checkpoint,
 * not only the ones that differ, because the customer's repository may drop its
 * copy at any time. History is not copied: the store is shallow.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  checkpointStoreDir,
  loadStoredWorktreeRecord,
  readSessionIdForWorktree,
  worktreeRecordPath,
} from "./customer-workspace.js";
import {
  readRunnerCheckpointFile,
  rememberRunnerCheckpoint,
} from "./runner-checkpoint-registry.js";
import { runCheckpointStoreGit, runSafeGit, SafeGitError, type SafeGitRecord } from "./safe-git.js";

export const CHECKPOINT_FILES_MISSING =
  "The saved files for this checkpoint are missing on this computer. Nothing was changed.";

const STORE_REF_PREFIX = "refs/checkpoints/";
const LEGACY_REF_PREFIX = "refs/worktree/clawql/checkpoints/";
const LIVE_PREFIX = "live-";

export function checkpointStoreRefName(checkpointId: string): string {
  return `${STORE_REF_PREFIX}${checkpointId}`;
}

export function isCheckpointStoreRef(ref: string | null | undefined): boolean {
  return ref?.startsWith(STORE_REF_PREFIX) === true;
}

export function requireCheckpointStoreDir(record: SafeGitRecord, env: NodeJS.ProcessEnv): string {
  const sessionId = readSessionIdForWorktree(record.workTree, env);
  if (!sessionId) {
    throw new Error("The runner has no saved git worktree record for this thread.");
  }
  return checkpointStoreDir(sessionId, env);
}

/** Git reads this list with `:` between entries, so each path is quoted. */
function alternates(...dirs: string[]): string {
  return dirs.map((dir) => `"${dir.replace(/["\\]/g, "\\$&")}"`).join(":");
}

const customerObjects = (record: SafeGitRecord): string => join(record.commonDir, "objects");
const storeObjects = (store: string): string => join(store, "objects");

export function ensureCheckpointStore(record: SafeGitRecord, env: NodeJS.ProcessEnv): string {
  const store = requireCheckpointStoreDir(record, env);
  if (existsSync(join(store, "HEAD"))) return store;
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const format = runSafeGit(record, ["rev-parse", "--show-object-format"], {
    env,
    configScope: "exec_only",
  }).trim();
  runCheckpointStoreGit(store, [
    "init",
    "--quiet",
    "--bare",
    "--template=",
    `--object-format=${format}`,
  ]);
  return store;
}

/** Git in the customer's worktree that can also read the thread's saved checkpoints. */
export function checkpointReadEnv(
  record: SafeGitRecord,
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return {
    ...env,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates(
      storeObjects(requireCheckpointStoreDir(record, env))
    ),
  };
}

/** Same, but every object git writes goes to the private store. */
export function checkpointWriteEnv(
  record: SafeGitRecord,
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return {
    ...env,
    GIT_OBJECT_DIRECTORY: storeObjects(ensureCheckpointStore(record, env)),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates(customerObjects(record)),
  };
}

/**
 * Same, but for a throwaway picture of the live worktree, as a preview or a diff
 * needs. Its objects are deleted when `run` returns.
 */
export function withThrowawayObjects<T>(
  record: SafeGitRecord,
  env: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv) => T
): T {
  const store = ensureCheckpointStore(record, env);
  for (const name of readdirSync(store)) {
    if (name.startsWith(LIVE_PREFIX)) rmSync(join(store, name), { recursive: true, force: true });
  }
  const dir = mkdtempSync(join(store, LIVE_PREFIX));
  try {
    return run({
      ...env,
      GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates(customerObjects(record), storeObjects(store)),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function storeCommits(store: string): string[] {
  const raw = runCheckpointStoreGit(store, [
    "for-each-ref",
    "--format=%(objectname)",
    STORE_REF_PREFIX,
  ]);
  return [...new Set(raw.split("\n").filter(Boolean))];
}

/** A clone made with `--filter` may lack files it never checked out. */
function isPartialClone(record: SafeGitRecord, env: NodeJS.ProcessEnv): boolean {
  try {
    const raw = runSafeGit(
      record,
      ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"],
      { env, configScope: "exec_only" }
    );
    return raw.trim() !== "";
  } catch {
    return false;
  }
}

/**
 * Save every object of `commit` in the store and point a ref at it.
 * `headSha` is the commit the thread was on. History stops there.
 */
export function saveCheckpointInStore(
  record: SafeGitRecord,
  input: {
    readonly checkpointId: string;
    readonly commit: string;
    readonly env: NodeJS.ProcessEnv;
  }
): string {
  const { commit, env } = input;
  const store = ensureCheckpointStore(record, env);
  const existing = storeCommits(store);
  if (!existing.includes(commit)) {
    const objects = alternates(customerObjects(record));
    const parents = commitParents(store, commit, objects);
    // The commit itself when the worktree was clean, else the commit it was on.
    const head = commit === currentHead(record, env) ? commit : (parents[0] ?? commit);
    const shallowPath = join(store, "shallow");
    const shallow = existsSync(shallowPath)
      ? readFileSync(shallowPath, "utf8").split("\n").filter(Boolean)
      : [];
    if (!shallow.includes(head)) writeFileSync(shallowPath, `${[...shallow, head].join("\n")}\n`);

    const pack = (missing: readonly string[]): void => {
      runCheckpointStoreGit(
        store,
        [
          "pack-objects",
          "--revs",
          "--non-empty",
          "--quiet",
          ...missing,
          join(storeObjects(store), "pack", "pack"),
        ],
        {
          input: `${[commit, ...existing.map((sha) => `^${sha}`)].join("\n")}\n`,
          alternateObjects: objects,
        }
      );
    };
    try {
      pack([]);
    } catch (error) {
      if (!isPartialClone(record, env)) throw error;
      pack(["--missing=allow-any"]);
    }
    runCheckpointStoreGit(store, ["prune-packed", "--quiet"]);
  }
  const ref = checkpointStoreRefName(input.checkpointId);
  runCheckpointStoreGit(store, ["update-ref", ref, commit]);
  return ref;
}

function currentHead(record: SafeGitRecord, env: NodeJS.ProcessEnv): string {
  return runSafeGit(record, ["rev-parse", "--verify", "HEAD^{commit}"], {
    env,
    configScope: "exec_only",
  }).trim();
}

/** Parents as written in the commit. `rev-list` would hide them behind the shallow boundary. */
function commitParents(store: string, commit: string, alternateObjects?: string): string[] {
  const raw = runCheckpointStoreGit(store, ["cat-file", "commit", commit], { alternateObjects });
  const header = raw.slice(0, raw.indexOf("\n\n"));
  return [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1] ?? "");
}

export function storeHasObjects(store: string, names: readonly string[]): boolean {
  if (!existsSync(join(store, "HEAD"))) return false;
  if (names.length === 0) return true;
  const raw = runCheckpointStoreGit(store, ["cat-file", "--batch-check=%(objecttype)"], {
    input: `${names.join("\n")}\n`,
  });
  return !/ missing$/m.test(raw);
}

export function resolveStoreRef(store: string, ref: string): string | null {
  if (!existsSync(join(store, "HEAD"))) return null;
  try {
    return runCheckpointStoreGit(store, ["rev-parse", "--verify", "--quiet", ref]).trim() || null;
  } catch {
    return null;
  }
}

/** Forget a checkpoint and rewrite the store without the files only it held. */
export function deleteCheckpointFromStore(
  record: SafeGitRecord,
  checkpointId: string,
  env: NodeJS.ProcessEnv
): void {
  const store = requireCheckpointStoreDir(record, env);
  if (!existsSync(join(store, "HEAD"))) return;
  runCheckpointStoreGit(store, ["update-ref", "-d", checkpointStoreRefName(checkpointId)]);
  const keep = storeCommits(store);
  if (keep.length === 0) {
    rmSync(store, { recursive: true, force: true });
    return;
  }
  const packDir = join(storeObjects(store), "pack");
  // allow-any: a partial clone's store may lack files the customer never had.
  const kept = runCheckpointStoreGit(
    store,
    ["pack-objects", "--revs", "--quiet", "--missing=allow-any", join(packDir, "pack")],
    { input: `${keep.join("\n")}\n` }
  ).trim();
  for (const name of readdirSync(packDir)) {
    if (!name.startsWith(`pack-${kept}.`)) rmSync(join(packDir, name), { force: true });
  }
  for (const name of readdirSync(storeObjects(store))) {
    if (/^[0-9a-f]{2}$/.test(name)) {
      rmSync(join(storeObjects(store), name), { recursive: true, force: true });
    }
  }
}

/**
 * Put a commit the agent dropped back into the customer's repository, so the
 * thread's branch can return to it. Returns false when that is not possible.
 */
export function returnCommitToRepository(
  record: SafeGitRecord,
  commit: string,
  env: NodeJS.ProcessEnv
): boolean {
  const has = (sha: string): boolean => {
    try {
      runSafeGit(record, ["cat-file", "-e", `${sha}^{commit}`], { env, configScope: "exec_only" });
      return true;
    } catch {
      return false;
    }
  };
  if (has(commit)) return true;
  const store = requireCheckpointStoreDir(record, env);
  if (!storeHasObjects(store, [`${commit}^{commit}`])) return false;
  if (!commitParents(store, commit).every(has)) return false;
  const pack = runCheckpointStoreGit(store, ["pack-objects", "--revs", "--stdout", "--quiet"], {
    input: `${commit}\n`,
    binary: true,
  });
  runSafeGit(record, ["unpack-objects", "-q"], { env, configScope: "exec_only", input: pack });
  return has(commit);
}

/**
 * Checkpoints made before this store existed are kept only by a ref in the
 * worktree, which `git gc` in the main checkout ignores. Move the ones that are
 * still whole. If gc already took one, drop its ref, because git refuses to
 * fetch in a worktree that has a ref to a missing object. Its record stays, so
 * rewinding it still says that the files are missing.
 */
export function moveLegacyCheckpoints(sessionId: string, env: NodeJS.ProcessEnv): number {
  if (!existsSync(worktreeRecordPath(sessionId, env))) return 0;
  const rows = Object.values(readRunnerCheckpointFile(sessionId, env).checkpoints)
    .filter((row) => row.anchorRef?.startsWith(LEGACY_REF_PREFIX))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (rows.length === 0) return 0;
  const record = loadStoredWorktreeRecord(sessionId, env);
  const git = (...args: string[]): string =>
    runSafeGit(record, args, { env, configScope: "exec_only" }).trim();
  const succeeds = (...args: string[]): boolean => {
    try {
      git(...args);
      return true;
    } catch (error) {
      if (error instanceof SafeGitError) throw error;
      return false;
    }
  };
  let moved = 0;
  for (const row of rows) {
    const legacyRef = row.anchorRef ?? "";
    if (!succeeds("rev-parse", "--verify", "--quiet", legacyRef)) continue;
    if (git("rev-parse", "--verify", legacyRef) !== row.beforeGitRef) continue;
    // Walks every file of the checkpoint, and fails when one is gone.
    if (
      succeeds("rev-list", "--objects", "--quiet", "--no-walk", row.beforeGitRef) ||
      (isPartialClone(record, env) && succeeds("cat-file", "-e", `${row.beforeGitRef}^{tree}`))
    ) {
      const anchorRef = saveCheckpointInStore(record, {
        checkpointId: row.checkpointId,
        commit: row.beforeGitRef,
        env,
      });
      rememberRunnerCheckpoint({ ...row, sessionId, anchorRef, env });
      moved += 1;
    }
    git("update-ref", "-d", legacyRef);
  }
  return moved;
}

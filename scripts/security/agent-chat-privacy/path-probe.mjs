/**
 * Decoy HOME + inventory path probe.
 * Prefers strace openat audit when available; always runs Node fs-audit preload.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDecoyHome } from "./decoys.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const probeScript = join(here, "inventory-probe.mjs");
const preload = join(here, "fs-audit-preload.mjs");

/**
 * @returns {{
 *   ok: boolean;
 *   strace: { available: boolean; skipped?: string; hits?: string[] };
 *   fsAudit: { hits: string[] };
 *   inventory?: unknown;
 *   decoyPaths: string[];
 *   error?: string;
 * }}
 */
export function runPathProbe() {
  const work = join(tmpdir(), `clawql-agent-chat-privacy-${process.pid}`);
  mkdirSync(work, { recursive: true });
  const { home, decoyPaths } = createDecoyHome(work);
  const auditPath = join(work, "fs-audit.txt");
  const straceLog = join(work, "strace.log");
  writeFileSync(auditPath, "", "utf8");

  const nodeArgs = ["--import", "tsx", "--require", preload, probeScript];
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAWQL_PRIVACY_FS_AUDIT_PATH: auditPath,
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    CLAWQL_AGENT_CHAT_AGENTS_DISABLED: "1",
  };

  const straceAvailable = spawnSync("strace", ["-V"], { encoding: "utf8" }).status === 0;

  /** @type {{ available: boolean; skipped?: string; hits?: string[] }} */
  let strace = { available: straceAvailable };
  let probe;

  if (straceAvailable) {
    probe = spawnSync(
      "strace",
      [
        "-f",
        "-e",
        "trace=openat,open,stat,statx,access,newfstatat",
        "-o",
        straceLog,
        process.execPath,
        ...nodeArgs,
      ],
      { cwd: root, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
    );
  } else {
    strace = {
      available: false,
      skipped:
        "strace not installed — Node fs-audit preload still ran; install strace for openat coverage",
    };
    probe = spawnSync(process.execPath, nodeArgs, {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
  }

  if (probe.status !== 0) {
    cleanup(work);
    return {
      ok: false,
      strace,
      fsAudit: { hits: [] },
      decoyPaths,
      error: `inventory probe exited ${probe.status}\nstdout:\n${probe.stdout}\nstderr:\n${probe.stderr}`,
    };
  }

  let inventory;
  try {
    inventory = JSON.parse((probe.stdout || "").trim().split("\n").filter(Boolean).at(-1) || "{}");
  } catch (err) {
    cleanup(work);
    return {
      ok: false,
      strace,
      fsAudit: { hits: [] },
      decoyPaths,
      error: `failed to parse inventory probe stdout: ${err}\n${probe.stdout}`,
    };
  }

  const fsHits = filterDecoyHits(
    existsSync(auditPath) ? readFileSync(auditPath, "utf8").split("\n").filter(Boolean) : [],
    decoyPaths
  );

  if (straceAvailable && existsSync(straceLog)) {
    const raw = readFileSync(straceLog, "utf8");
    strace.hits = filterDecoyHits(raw.split("\n"), decoyPaths);
  }

  const ok = fsHits.length === 0 && (strace.hits?.length ?? 0) === 0;
  cleanup(work);

  return {
    ok,
    strace,
    fsAudit: { hits: fsHits },
    inventory,
    decoyPaths,
    error: ok
      ? undefined
      : `decoy credential path(s) were opened while agents were disabled:\nfs=${JSON.stringify(fsHits)}\nstrace=${JSON.stringify(strace.hits ?? [])}`,
  };
}

/**
 * @param {string[]} lines
 * @param {string[]} decoyPaths
 */
function filterDecoyHits(lines, decoyPaths) {
  /** @type {string[]} */
  const hits = [];
  for (const decoy of decoyPaths) {
    for (const line of lines) {
      if (line.includes(decoy)) {
        hits.push(decoy);
        break;
      }
    }
  }
  return hits;
}

/** @param {string} work */
function cleanup(work) {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

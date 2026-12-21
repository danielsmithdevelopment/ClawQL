/**
 * Track D3 — worktree / workspace invariant for Cloud Agent Chat.
 *
 * Assert containment before start and before each turn. Fail closed when the
 * workspace cannot be confirmed. Do not reimplement runner worktree ownership
 * in the console — only verify the path the console (or runner) claims.
 */
import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";

import { Effect } from "effect";

import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";

export type WorkspaceInvariantOk = {
  readonly ok: true;
  readonly workspaceAbs: string;
  readonly orgHomeAbs: string;
  readonly label: string;
};

export type WorkspaceInvariantFail = {
  readonly ok: false;
  readonly reason: string;
  readonly code:
    | "session_id_invalid"
    | "path_escape"
    | "missing"
    | "not_directory"
    | "realpath_failed"
    | "label_mismatch"
    | "git_toplevel_mismatch";
};

export type WorkspaceInvariantResult = WorkspaceInvariantOk | WorkspaceInvariantFail;

export type WorkspaceInvariantError = Error & {
  readonly code: WorkspaceInvariantFail["code"];
};

/** Relative journal label for a session workspace. */
export function sessionWorkspaceLabel(sessionId: string): string {
  return `agent-workspaces/${sessionId}`;
}

/** True when candidate is root or a strict child (after resolve). */
export function isPathContained(rootAbs: string, candidateAbs: string): boolean {
  const root = resolve(rootAbs);
  const candidate = resolve(candidateAbs);
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Pure binding check used by property tests and the Effect assert.
 * Paths should already be canonical when possible; this still `resolve`s them.
 * `cwdCandidate` is what an ACP / runner would receive as cwd.
 */
export function confirmWorkspaceBinding(input: {
  readonly orgHomeAbs: string;
  readonly sessionId: string;
  readonly cwdCandidate: string;
  readonly expectedLabel?: string | null;
  /** When set, must equal the workspace realpath (git worktree reconcile). */
  readonly gitToplevelAbs?: string | null;
}): WorkspaceInvariantResult {
  const sessionId = input.sessionId.trim();
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("..") ||
    sessionId.startsWith(".")
  ) {
    return {
      ok: false,
      reason: "Session id is not a safe workspace segment.",
      code: "session_id_invalid",
    };
  }

  const label = input.expectedLabel?.trim() || sessionWorkspaceLabel(sessionId);
  if (basename(label) !== sessionId && !label.endsWith(`/${sessionId}`)) {
    return {
      ok: false,
      reason: `Workspace label ${label} does not match session ${sessionId}.`,
      code: "label_mismatch",
    };
  }

  const orgHomeAbs = resolve(input.orgHomeAbs);
  const expectedAbs = resolve(join(orgHomeAbs, "Dashboard", "agent-workspaces", sessionId));
  const cwdAbs = resolve(input.cwdCandidate);

  if (!isPathContained(orgHomeAbs, expectedAbs)) {
    return {
      ok: false,
      reason: "Expected workspace escapes the org home.",
      code: "path_escape",
    };
  }
  if (!isPathContained(orgHomeAbs, cwdAbs)) {
    return {
      ok: false,
      reason: `Agent cwd ${cwdAbs} escapes the org home.`,
      code: "path_escape",
    };
  }
  // cwd must be exactly the session leaf (basename match + under agent-workspaces).
  if (basename(cwdAbs) !== sessionId) {
    return {
      ok: false,
      reason: `Agent cwd ${cwdAbs} is not the session workspace leaf ${sessionId}.`,
      code: "path_escape",
    };
  }
  const workspacesRoot = resolve(join(orgHomeAbs, "Dashboard", "agent-workspaces"));
  if (!isPathContained(workspacesRoot, cwdAbs) || cwdAbs === workspacesRoot) {
    return {
      ok: false,
      reason: `Agent cwd ${cwdAbs} is outside Dashboard/agent-workspaces.`,
      code: "path_escape",
    };
  }
  if (input.gitToplevelAbs) {
    const top = resolve(input.gitToplevelAbs);
    if (top !== cwdAbs && !isPathContained(cwdAbs, top) && !isPathContained(top, cwdAbs)) {
      return {
        ok: false,
        reason: `Git toplevel ${top} does not match session workspace ${cwdAbs}.`,
        code: "git_toplevel_mismatch",
      };
    }
  }

  return {
    ok: true,
    workspaceAbs: cwdAbs,
    orgHomeAbs,
    label,
  };
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/**
 * Ensure the session workspace directory exists under the org home, then
 * realpath-confirm it. Fail closed on escape / missing / not-a-directory.
 */
export const assertSessionWorkspaceEffect = (input: {
  readonly orgId?: string | null;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceLabel?: string | null;
  /** Optional git toplevel for post-restart reconcile. */
  readonly gitToplevelAbs?: string | null;
  /** When false, do not mkdir — only confirm an existing path. */
  readonly createIfMissing?: boolean;
}): Effect.Effect<WorkspaceInvariantOk, WorkspaceInvariantError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgHome = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env,
    }).pipe(
      Effect.mapError(
        (e) =>
          Object.assign(new Error(e.detail ?? e.reason), {
            code: "path_escape" as const,
          }) satisfies WorkspaceInvariantError
      )
    );

    const orgHomeReal = (yield* Effect.promise(() => realpathOrNull(orgHome))) ?? resolve(orgHome);
    const expected = resolve(join(orgHomeReal, "Dashboard", "agent-workspaces", input.sessionId));
    const createIfMissing = input.createIfMissing !== false;

    if (createIfMissing) {
      yield* Effect.tryPromise({
        try: () => mkdir(expected, { recursive: true }),
        catch: (cause) =>
          Object.assign(new Error(cause instanceof Error ? cause.message : String(cause)), {
            code: "realpath_failed" as const,
          }) satisfies WorkspaceInvariantError,
      });
    }

    const real = yield* Effect.tryPromise({
      try: async () => {
        const rp = await realpathOrNull(expected);
        if (!rp) throw new Error(`Workspace missing or realpath failed: ${expected}`);
        return rp;
      },
      catch: (cause) =>
        Object.assign(new Error(cause instanceof Error ? cause.message : String(cause)), {
          code: "realpath_failed" as const,
        }) satisfies WorkspaceInvariantError,
    });

    const st = yield* Effect.tryPromise({
      try: () => stat(real),
      catch: () =>
        Object.assign(new Error(`Workspace missing: ${real}`), {
          code: "missing" as const,
        }) satisfies WorkspaceInvariantError,
    });
    if (!st.isDirectory()) {
      return yield* Effect.fail(
        Object.assign(new Error(`Workspace is not a directory: ${real}`), {
          code: "not_directory" as const,
        }) satisfies WorkspaceInvariantError
      );
    }

    const binding = confirmWorkspaceBinding({
      orgHomeAbs: orgHomeReal,
      sessionId: input.sessionId,
      cwdCandidate: real,
      expectedLabel: input.workspaceLabel ?? sessionWorkspaceLabel(input.sessionId),
      gitToplevelAbs: input.gitToplevelAbs,
    });
    if (!binding.ok) {
      return yield* Effect.fail(
        Object.assign(new Error(binding.reason), {
          code: binding.code,
        }) satisfies WorkspaceInvariantError
      );
    }
    return binding;
  });

/**
 * After a console restart the in-memory live map is empty but the journal may
 * still say `working`. Mark those sessions blocked so a person can resume —
 * do not silently re-attach a local ACP (never-build: no second runner).
 */
export function orphanWorkingAfterRestart(input: {
  readonly status: string;
  readonly liveTurnPresent: boolean;
}): { readonly orphan: boolean; readonly reason: string | null } {
  if (input.status !== "working") return { orphan: false, reason: null };
  if (input.liveTurnPresent) return { orphan: false, reason: null };
  return {
    orphan: true,
    reason:
      "Console restarted while this turn was running. Local ACP did not survive; resume or start again. A remote runner keeps the turn alive across console restarts.",
  };
}

export {
  CONTINUITY_LOCAL_FALLBACK_LOST,
  CONTINUITY_LOCAL_MODEL_LOST,
  CONTINUITY_REMOTE_LOST,
  CONTINUITY_REMOTE_SURVIVED,
} from "@/lib/managed/live/agent-chat-continuity";

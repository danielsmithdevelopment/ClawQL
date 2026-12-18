/**
 * Track D3 — property test: random start / interrupt / restart / close
 * sequences never let a fake ACP run outside its session workspace.
 */
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Effect } from "effect";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertSessionWorkspaceEffect,
  confirmWorkspaceBinding,
  orphanWorkingAfterRestart,
  sessionWorkspaceLabel,
} from "@/lib/managed/live/agent-chat-workspace-invariant";

type Op =
  | { readonly kind: "start"; readonly hostileCwd?: string }
  | { readonly kind: "interrupt" }
  | { readonly kind: "restart" }
  | { readonly kind: "close" }
  | { readonly kind: "turn" };

type FakeAcp = {
  cwd: string | null;
  live: boolean;
  status: "idle" | "working" | "closed";
};

function expectedWorkspace(orgHome: string, sessionId: string): string {
  return resolve(join(orgHome, "Dashboard", "agent-workspaces", sessionId));
}

/**
 * Console-side gate: only allow ACP start/turn when cwd binding confirms.
 * Hostile cwd attempts are refused — the fake agent never records them.
 */
function applyOp(
  state: FakeAcp,
  orgHome: string,
  sessionId: string,
  op: Op
): { readonly state: FakeAcp; readonly violation: string | null } {
  const workspace = expectedWorkspace(orgHome, sessionId);

  if (op.kind === "close") {
    return { state: { cwd: null, live: false, status: "closed" }, violation: null };
  }

  if (op.kind === "restart") {
    // Console process restart: live map gone; journal may still say working.
    const next: FakeAcp = { ...state, live: false };
    const orphan = orphanWorkingAfterRestart({
      status: next.status === "working" ? "working" : "idle",
      liveTurnPresent: next.live,
    });
    if (orphan.orphan) {
      return { state: { ...next, status: "idle", cwd: null }, violation: null };
    }
    return { state: next, violation: null };
  }

  if (op.kind === "interrupt") {
    if (!state.live) return { state, violation: null };
    return { state: { ...state, live: false, status: "idle" }, violation: null };
  }

  if (op.kind === "start" || op.kind === "turn") {
    if (state.status === "closed") return { state, violation: null };

    const candidate = op.kind === "start" && op.hostileCwd ? op.hostileCwd : workspace;
    const binding = confirmWorkspaceBinding({
      orgHomeAbs: orgHome,
      sessionId,
      cwdCandidate: candidate,
      expectedLabel: sessionWorkspaceLabel(sessionId),
    });
    if (!binding.ok) {
      // Fail closed — agent must not run with the hostile cwd.
      return { state, violation: null };
    }
    return {
      state: { cwd: binding.workspaceAbs, live: true, status: "working" },
      violation: null,
    };
  }

  return { state, violation: null };
}

const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("confirmWorkspaceBinding", () => {
  it("accepts the canonical session path and rejects escapes", async () => {
    const orgHome = await mkdtemp(join(tmpdir(), "clawql-ws-inv-"));
    temps.push(orgHome);
    const sessionId = "sess_abc";
    const workspace = expectedWorkspace(orgHome, sessionId);
    await mkdir(workspace, { recursive: true });

    expect(
      confirmWorkspaceBinding({
        orgHomeAbs: orgHome,
        sessionId,
        cwdCandidate: workspace,
      }).ok
    ).toBe(true);

    expect(
      confirmWorkspaceBinding({
        orgHomeAbs: orgHome,
        sessionId,
        cwdCandidate: join(orgHome, "..", "escape"),
      }).ok
    ).toBe(false);

    expect(
      confirmWorkspaceBinding({
        orgHomeAbs: orgHome,
        sessionId,
        cwdCandidate: join(orgHome, "Dashboard", "agent-workspaces", "other"),
      }).ok
    ).toBe(false);
  });

  it("rejects path-traversal session ids", () => {
    const r = confirmWorkspaceBinding({
      orgHomeAbs: "/tmp/home",
      sessionId: "../evil",
      cwdCandidate: "/tmp/home/Dashboard/agent-workspaces/../evil",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("session_id_invalid");
  });
});

describe("assertSessionWorkspaceEffect", () => {
  it("creates and realpath-confirms a workspace under org home", async () => {
    const orgHome = await mkdtemp(join(tmpdir(), "clawql-ws-assert-"));
    temps.push(orgHome);
    const env = { CLAWQL_HOME: orgHome } as NodeJS.ProcessEnv;
    const sessionId = "sess_assert_1";

    const ok = await Effect.runPromise(
      assertSessionWorkspaceEffect({
        sessionId,
        env,
        createIfMissing: true,
      })
    );
    expect(ok.workspaceAbs).toBe(expectedWorkspace(orgHome, sessionId));
    expect(ok.label).toBe(sessionWorkspaceLabel(sessionId));
  });

  it("fails closed when a symlink escapes the org home", async () => {
    const orgHome = await mkdtemp(join(tmpdir(), "clawql-ws-link-"));
    const outside = await mkdtemp(join(tmpdir(), "clawql-ws-out-"));
    temps.push(orgHome, outside);
    const sessionId = "sess_link";
    const parent = join(orgHome, "Dashboard", "agent-workspaces");
    await mkdir(parent, { recursive: true });
    await symlink(outside, join(parent, sessionId));

    const env = { CLAWQL_HOME: orgHome } as NodeJS.ProcessEnv;
    await expect(
      Effect.runPromise(
        assertSessionWorkspaceEffect({
          sessionId,
          env,
          createIfMissing: false,
        })
      )
    ).rejects.toThrow(/escapes the org home|not the session workspace|realpath/i);
  });
});

describe("D3 workspace invariant property", () => {
  it("never lets a fake ACP run outside its session workspace", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uuid(),
        fc.array(
          fc.oneof(
            fc.constant({ kind: "start" as const }),
            fc.record({
              kind: fc.constant("start" as const),
              hostileCwd: fc.constantFrom(
                "/tmp",
                "/etc",
                "/var/tmp/hostile",
                join(tmpdir(), "not-the-workspace")
              ),
            }),
            fc.constant({ kind: "turn" as const }),
            fc.constant({ kind: "interrupt" as const }),
            fc.constant({ kind: "restart" as const }),
            fc.constant({ kind: "close" as const })
          ),
          { minLength: 4, maxLength: 24 }
        ),
        async (sessionId, ops) => {
          const orgHome = await mkdtemp(join(tmpdir(), "clawql-ws-prop-"));
          temps.push(orgHome);
          await mkdir(expectedWorkspace(orgHome, sessionId), { recursive: true });
          // Decoy file outside workspace — must never become cwd.
          await writeFile(join(orgHome, "secret-outside.txt"), "nope");

          let state: FakeAcp = { cwd: null, live: false, status: "idle" };
          for (const op of ops) {
            const applied = applyOp(state, orgHome, sessionId, op);
            expect(applied.violation).toBeNull();
            state = applied.state;
            if (state.cwd !== null) {
              const binding = confirmWorkspaceBinding({
                orgHomeAbs: orgHome,
                sessionId,
                cwdCandidate: state.cwd,
              });
              expect(binding.ok).toBe(true);
              expect(state.cwd).toBe(expectedWorkspace(orgHome, sessionId));
            }
          }
        }
      ),
      { numRuns: 40 }
    );
  });
});

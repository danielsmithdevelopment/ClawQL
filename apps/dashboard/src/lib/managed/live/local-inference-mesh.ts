/**
 * Consume a one-time tailnet auth key without persisting it.
 * Same-machine console may run the mesh client. Hosted console cannot
 * enroll the visitor machine, must not accept an auth key, and must not
 * run Tailscale on Ontologiql's servers.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Effect } from "effect";

import {
  HostedExecutionBlockedError,
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import type { LocalInferenceMeshControlPlane } from "@/lib/managed/live/local-inference-store";

const execFileAsync = promisify(execFile);

export const HOSTED_MESH_JOIN_COMMAND = "tailscale up --auth-key=<one-time-key>";
export const HOSTED_HEADSCALE_JOIN_COMMAND =
  "tailscale up --auth-key=<one-time-key> --login-server=<headscale-url>";

export type MeshJoinResult = {
  readonly consumed: boolean;
  readonly joinedOnConsoleHost: boolean;
  readonly detail: string;
};

function commandExists(bin: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  assertHostExecutionAllowed("local-inference-mesh", env);
  return execFileAsync(bin, ["version"], { timeout: 3_000 })
    .then(() => true)
    .catch(() =>
      execFileAsync("which", [bin], { timeout: 2_000 })
        .then(() => true)
        .catch(() => false)
    );
}

export function hostedMeshJoinCommand(input: {
  readonly controlPlane: LocalInferenceMeshControlPlane;
  readonly loginServer?: string | null;
}): string {
  if (input.controlPlane === "headscale") {
    const login = input.loginServer?.trim();
    return login
      ? `tailscale up --auth-key=<one-time-key> --login-server=${login}`
      : HOSTED_HEADSCALE_JOIN_COMMAND;
  }
  return HOSTED_MESH_JOIN_COMMAND;
}

export function assertMeshAuthKeyShape(authKey: string): string {
  const key = authKey.trim();
  if (!key) {
    throw new Error("Mesh and certificate: paste a one-time auth key.");
  }
  if (key.length > 512) {
    throw new Error("Mesh and certificate: the auth key is too long.");
  }
  if (/\s/.test(key)) {
    throw new Error("Mesh and certificate: the auth key must be a single token.");
  }
  return key;
}

export const consumeMeshAuthKeyEffect = (input: {
  readonly authKey: string;
  readonly controlPlane: LocalInferenceMeshControlPlane;
  readonly loginServer?: string | null;
  readonly consoleHostIsLocal: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<MeshJoinResult, Error> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      if (isHostedExecutionBlocked(env)) {
        throw new HostedExecutionBlockedError({ operation: "local-inference-mesh" });
      }
      const authKey = assertMeshAuthKeyShape(input.authKey);
      if (!input.consoleHostIsLocal) {
        return {
          consumed: true,
          joinedOnConsoleHost: false,
          detail: `Mesh and certificate: join the mesh on the machine that will run clawql-inference. Run: ${hostedMeshJoinCommand(input)}`,
        };
      }
      assertHostExecutionAllowed("local-inference-mesh", env);
      const hasTailscale = await commandExists("tailscale", env);
      if (!hasTailscale) {
        throw new Error(
          "Mesh and certificate: the tailscale client is not running on this console host. Install and start the mesh client, then paste a fresh auth key."
        );
      }
      const args = ["up", `--auth-key=${authKey}`];
      if (input.controlPlane === "headscale") {
        const login = input.loginServer?.trim();
        if (!login) {
          throw new Error(
            "Mesh and certificate: Headscale needs the control-plane login server URL."
          );
        }
        args.push(`--login-server=${login}`);
      }
      try {
        await execFileAsync("tailscale", args, { timeout: 120_000 });
      } catch {
        throw new Error(
          "Mesh and certificate: the mesh client refused the auth key. The key may be expired, or the control plane may be wrong."
        );
      }
      return {
        consumed: true,
        joinedOnConsoleHost: true,
        detail:
          "Mesh and certificate: this console host joined the mesh. The auth key was not stored.",
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

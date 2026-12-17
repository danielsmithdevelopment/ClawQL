/**
 * Official coding-agent CLI inventory for Cloud Agent Chat.
 * Looks up executable names on PATH. Does not read credential files.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { Effect } from "effect";

export type OfficialCodingAgentId = "claude" | "codex" | "cursor" | "opencode";

export type OfficialCodingAgent = {
  readonly id: OfficialCodingAgentId;
  readonly label: string;
  readonly binaries: readonly string[];
  /** True when this slice can start the CLI over Agent Client Protocol. */
  readonly acpLaunch: boolean;
  readonly present: boolean;
  readonly resolvedPath: string | null;
};

const OFFICIAL: readonly Omit<OfficialCodingAgent, "present" | "resolvedPath">[] = [
  {
    id: "claude",
    label: "Claude Code",
    binaries: ["claude", "claude-code"],
    acpLaunch: false,
  },
  { id: "codex", label: "Codex", binaries: ["codex"], acpLaunch: false },
  {
    id: "cursor",
    label: "Cursor",
    binaries: ["agent", "cursor-agent", "cursor"],
    acpLaunch: true,
  },
  { id: "opencode", label: "OpenCode", binaries: ["opencode"], acpLaunch: false },
];

async function findExecutable(
  names: readonly string[],
  pathEnv: string,
): Promise<string | null> {
  const dirs = pathEnv.split(delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep looking. Missing files are expected.
      }
    }
  }
  return null;
}

export const listOfficialCodingAgentsEffect = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<readonly OfficialCodingAgent[]> =>
  Effect.tryPromise({
    try: async () => {
      const pathEnv = env.PATH ?? "";
      const rows: OfficialCodingAgent[] = [];
      for (const row of OFFICIAL) {
        const resolvedPath = await findExecutable(row.binaries, pathEnv);
        rows.push({
          ...row,
          present: resolvedPath !== null,
          resolvedPath,
        });
      }
      return rows;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.orDie);

export function cursorAcpBinary(
  agents: readonly OfficialCodingAgent[],
): OfficialCodingAgent | undefined {
  return agents.find((row) => row.id === "cursor" && row.present && row.resolvedPath);
}

export function launchBlockReason(agents: readonly OfficialCodingAgent[]): string | null {
  const cursor = cursorAcpBinary(agents);
  if (cursor?.resolvedPath?.endsWith("/agent") || cursor?.resolvedPath?.endsWith("\\agent")) {
    return null;
  }
  if (cursor) {
    return "Cursor is installed, but this console starts only the official Agent Client Protocol binary named agent. Install that binary, or sign in to Cursor on this server, then try again.";
  }
  const others = agents.filter((row) => row.present).map((row) => row.label);
  if (others.length > 0) {
    return `${others.join(", ")} ${others.length === 1 ? "is" : "are"} installed. This console does not start ${others.length === 1 ? "that CLI" : "those CLIs"} yet. Cursor's official agent binary is the launch path in this release.`;
  }
  return "No official coding-agent CLI is installed on this server. Install Cursor's agent binary, sign in there, and send the message again. ClawQL does not make up a reply.";
}

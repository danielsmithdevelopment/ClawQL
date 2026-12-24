/**
 * Official coding-agent launch catalog for Cloud Agent Chat.
 * Looks up executable names on PATH. Does not read credential files.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { Effect } from "effect";

export type OfficialCodingAgentId =
  | "claude"
  | "codex"
  | "cursor"
  | "opencode"
  | "pi"
  | "grok"
  | "antigravity"
  | "gemini"
  | "kiro"
  | "copilot"
  | "goose"
  | "cline"
  | "qwen"
  | "muse"
  | "fx"
  | "droid"
  | "hermes"
  | "openclaw";

export type OfficialCodingAgent = {
  readonly id: OfficialCodingAgentId;
  readonly label: string;
  readonly binaries: readonly string[];
  readonly args: readonly string[];
  /** npm package used only when the ACP binary is not already installed. */
  readonly npxPackage: string | null;
  readonly present: boolean;
  readonly resolvedPath: string | null;
  readonly launch: AgentLaunch | null;
};

export type AgentLaunch = {
  readonly command: string;
  readonly args: readonly string[];
};

type CatalogRow = Omit<OfficialCodingAgent, "present" | "resolvedPath" | "launch">;

const OFFICIAL: readonly CatalogRow[] = [
  {
    id: "claude",
    label: "Claude Code",
    binaries: ["claude-agent-acp"],
    args: [],
    npxPackage: "@agentclientprotocol/claude-agent-acp",
  },
  {
    id: "codex",
    label: "Codex",
    binaries: ["codex-acp"],
    args: [],
    npxPackage: "@agentclientprotocol/codex-acp",
  },
  {
    id: "cursor",
    label: "Cursor",
    binaries: ["agent", "cursor-agent"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "opencode",
    label: "OpenCode",
    binaries: ["opencode"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "pi",
    label: "Pi",
    binaries: ["pi-acp"],
    args: [],
    npxPackage: "pi-acp",
  },
  {
    id: "grok",
    label: "Grok Build",
    binaries: ["grok"],
    args: ["agent", "stdio"],
    npxPackage: "@xai-official/grok",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    binaries: ["agy"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    binaries: ["gemini"],
    args: ["--acp"],
    npxPackage: null,
  },
  {
    id: "kiro",
    label: "Kiro",
    binaries: ["kiro-cli"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "copilot",
    label: "Copilot CLI",
    binaries: ["copilot"],
    args: ["--acp"],
    npxPackage: null,
  },
  {
    id: "goose",
    label: "Goose",
    binaries: ["goose"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "cline",
    label: "Cline",
    binaries: ["cline"],
    args: ["--acp"],
    npxPackage: null,
  },
  {
    id: "qwen",
    label: "Qwen Code",
    binaries: ["qwen"],
    args: ["--acp"],
    npxPackage: null,
  },
  {
    id: "muse",
    label: "Muse Code",
    binaries: ["muse"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "fx",
    label: "fx",
    binaries: ["fx"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "droid",
    label: "Droid",
    binaries: ["droid"],
    args: ["exec", "--output-format", "acp"],
    npxPackage: null,
  },
  {
    id: "hermes",
    label: "Hermes",
    binaries: ["hermes-acp", "hermes"],
    args: ["acp"],
    npxPackage: null,
  },
  {
    id: "openclaw",
    label: "OpenClaw",
    binaries: ["openclaw"],
    args: ["acp"],
    npxPackage: null,
  },
];

async function findExecutable(names: readonly string[], pathEnv: string): Promise<string | null> {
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

async function resolveLaunch(
  row: CatalogRow,
  pathEnv: string
): Promise<{ present: boolean; resolvedPath: string | null; launch: AgentLaunch | null }> {
  if (row.id === "pi") {
    const pi = await findExecutable(["pi"], pathEnv);
    if (!pi) return { present: false, resolvedPath: null, launch: null };
  }
  if (row.id === "hermes") {
    const hermesAcp = await findExecutable(["hermes-acp"], pathEnv);
    if (hermesAcp) {
      return {
        present: true,
        resolvedPath: hermesAcp,
        launch: { command: hermesAcp, args: [] },
      };
    }
    const hermes = await findExecutable(["hermes"], pathEnv);
    if (hermes) {
      return {
        present: true,
        resolvedPath: hermes,
        launch: { command: hermes, args: ["acp"] },
      };
    }
    return { present: false, resolvedPath: null, launch: null };
  }
  const resolvedPath = await findExecutable(row.binaries, pathEnv);
  if (resolvedPath) {
    return {
      present: true,
      resolvedPath,
      launch: { command: resolvedPath, args: row.args },
    };
  }
  if (row.npxPackage) {
    const npx = await findExecutable(["npx"], pathEnv);
    if (npx) {
      const args =
        row.id === "grok" ? ["-y", row.npxPackage, "agent", "stdio"] : ["-y", row.npxPackage];
      return {
        present: true,
        resolvedPath: npx,
        launch: { command: npx, args },
      };
    }
  }
  return { present: false, resolvedPath: null, launch: null };
}

export function officialCodingAgentCatalog(): readonly {
  readonly id: OfficialCodingAgentId;
  readonly label: string;
}[] {
  return OFFICIAL.map((row) => ({ id: row.id, label: row.label }));
}

export const listOfficialCodingAgentsEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<readonly OfficialCodingAgent[]> =>
  Effect.tryPromise({
    try: async () => {
      const pathEnv = env.PATH ?? "";
      const rows: OfficialCodingAgent[] = [];
      for (const row of OFFICIAL) {
        const resolved = await resolveLaunch(row, pathEnv);
        rows.push({ ...row, ...resolved });
      }
      return rows;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.orDie);

export function cursorAcpBinary(
  agents: readonly OfficialCodingAgent[]
): OfficialCodingAgent | undefined {
  return agents.find((row) => row.id === "cursor" && row.launch);
}

export function launchBlockReason(agents: readonly OfficialCodingAgent[]): string | null {
  if (agents.some((row) => row.launch)) return null;
  return "No coding-agent CLI is installed on this server. Install one of the supported agents, sign in with that agent's own login, and send the message again.";
}

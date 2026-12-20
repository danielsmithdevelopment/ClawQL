/**
 * Runner-owned session workspace. The console may send a workspace label, but
 * the runner derives the path from the authenticated org and session. A caller
 * path is not a spawn cwd.
 */
import { mkdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export class RunnerWorkspaceError extends Error {
  readonly code = "workspace_unresolved";
  constructor(message: string) {
    super(message);
    this.name = "RunnerWorkspaceError";
  }
}

const truthy = (raw: string | undefined): boolean => {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
};

function sanitizePathSegment(raw: string, label: string): string {
  const id = raw.trim();
  if (!id) {
    throw new RunnerWorkspaceError(`${label} is required`);
  }
  if (
    id === "." ||
    id.startsWith(".") ||
    id.includes("..") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("\0")
  ) {
    throw new RunnerWorkspaceError(`${label} must be a single path segment`);
  }
  return id;
}

function managedHome(env: NodeJS.ProcessEnv): string {
  const home = env.CLAWQL_HOME?.trim();
  if (!home) {
    throw new RunnerWorkspaceError("CLAWQL_HOME is required to resolve the session workspace");
  }
  return home;
}

function multiTenant(env: NodeJS.ProcessEnv): boolean {
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  return Boolean(
    env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim()
  );
}

/**
 * `$CLAWQL_HOME/orgs/<orgId>/Dashboard/agent-workspaces/<sessionId>` in
 * multi-tenant mode, otherwise `$CLAWQL_HOME/Dashboard/agent-workspaces/<sessionId>`.
 * The result is absolute and stays under the org home.
 */
export function resolveRunnerSessionWorkspace(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const env = input.env ?? process.env;
  const orgId = sanitizePathSegment(input.orgId, "orgId");
  const sessionId = sanitizePathSegment(input.sessionId, "sessionId");
  const home = managedHome(env);
  const orgHome = multiTenant(env) ? join(home, "orgs", orgId) : home;
  const workspace = resolve(orgHome, "Dashboard", "agent-workspaces", sessionId);
  const root = resolve(orgHome);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (workspace !== root && !workspace.startsWith(prefix)) {
    throw new RunnerWorkspaceError("session workspace escaped the org home");
  }
  return workspace;
}

/** Resolve the session workspace and create the directory the runner will spawn in. */
export function ensureRunnerSessionWorkspace(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const workspace = resolveRunnerSessionWorkspace(input);
  mkdirSync(workspace, { recursive: true });
  return workspace;
}

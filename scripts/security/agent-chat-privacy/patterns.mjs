/**
 * Shared forbidden markers for Cloud Agent Chat privacy scans.
 * Extends apps/dashboard/src/lib/managed/agent-chat-privacy.test.ts.
 */

/** Relative to apps/dashboard/src — same surface as the unit guard, plus host views. */
export const DASHBOARD_AGENT_CHAT_FILES = [
  "lib/managed/live/agent-chat-inventory.ts",
  "lib/managed/live/agent-chat-acp-hatch.ts",
  "lib/managed/live/agent-chat-local.ts",
  "lib/managed/live/agent-chat-pi.ts",
  "lib/managed/live/agent-chat-models.ts",
  "lib/managed/live/agent-chat-runtime.ts",
  "lib/managed/live/agent-chat-workspace.ts",
  "lib/managed/live/agent-chat-diff-modes.ts",
  "lib/managed/agent-chat-diff-view.ts",
  "lib/managed/agent-chat-host-view.ts",
  "lib/managed/live/agent-chat-permissions.ts",
  "lib/managed/live/agent-chat-turn.ts",
  "lib/managed/live/agent-chat-governance.ts",
  "lib/managed/agent-chat-governance-view.ts",
  "lib/managed/live/agent-chat-attention.ts",
  "lib/managed/live/agent-chat-checkpoints.ts",
  "lib/managed/live/agent-chat-push.ts",
  "lib/managed/live/agent-chat-runner-host.ts",
  "lib/managed/live/agent-session-journal.ts",
  "lib/managed/live/sessions.ts",
  "components/managed/AgentChatPage.tsx",
  "app/agent-chat/page.tsx",
  "app/api/managed/agent-chat/route.ts",
];

/**
 * Patterns that must not appear as product strings in Cloud Agent Chat sources.
 * Intentionally excludes the privacy suite and unit-guard files themselves.
 */
export const FORBIDDEN_SOURCE_PATTERNS = [
  { id: "credentials-json", re: /\.credentials\.json/ },
  { id: "claude-credentials-dir", re: /\.claude\/\.credentials/ },
  { id: "codex-auth-json", re: /\.codex\/auth\.json/ },
  { id: "third-party-cockpit-t3", re: /t3code/i },
  { id: "third-party-cockpit-ping", re: /pingdotgg/i },
  { id: "full-access-default", re: /Full access/ },
  { id: "allow-always", re: /allow-always/ },
  { id: "telemetry-endpoint", re: /telemetry\.clawql\.(com|io|invalid)/i },
  { id: "honeycomb", re: /api\.honeycomb\.io/i },
  { id: "posthog", re: /app\.posthog\.com/i },
  { id: "segment", re: /api\.segment\.io/i },
  { id: "amplitude", re: /api2?\.amplitude\.com/i },
  { id: "datadog-intake", re: /browser-intake-datadoghq/i },
];

/**
 * Packaged clawql-agents dist: credential/telemetry/cockpit markers only.
 * ACP protocol types may list `allow-always` as an option id; that is not a
 * Cloud Agent Chat Full-access default (the dashboard scan covers that).
 */
export const FORBIDDEN_DIST_PATTERNS = FORBIDDEN_SOURCE_PATTERNS.filter(
  (p) => p.id !== "allow-always" && p.id !== "full-access-default"
);

/** Marker value written into every decoy credential fixture. */
export const DECOY_MARKER = "DECOY_NOT_A_SECRET";

/**
 * Relative paths under a fake HOME that Agent Chat must never open when agents
 * are disabled (inventory / path probe only).
 */
export const DECOY_RELATIVE_PATHS = [
  ".credentials.json",
  ".claude/.credentials.json",
  ".claude.json",
  ".codex/auth.json",
  ".codex/config.json",
  ".config/claude/credentials.json",
];

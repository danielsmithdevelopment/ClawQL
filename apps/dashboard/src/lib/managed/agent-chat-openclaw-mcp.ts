/**
 * OpenClaw ACP cannot take ClawQL MCP on session/new.
 * Keep Node imports out of this module — the Agent Chat composer uses it.
 */
export const OPENCLAW_MCP_SELECTION_NOTE =
  "ClawQL MCP cannot attach to OpenClaw. Configure MCP on the OpenClaw Gateway.";

export const OPENCLAW_MCP_SKIP_NOTE =
  "ClawQL MCP not attached — OpenClaw ACP rejects per-session MCP servers. Configure MCP on the OpenClaw Gateway instead.";

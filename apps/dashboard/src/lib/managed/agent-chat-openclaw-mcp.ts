/**
 * OpenClaw supports MCP on its Gateway. Its ACP bridge rejects per-session
 * mcpServers, so this console cannot attach ClawQL MCP for one turn.
 * Keep Node imports out of this module — the Agent Chat composer uses it.
 */
export const OPENCLAW_MCP_SELECTION_NOTE =
  "Ontologiql MCP cannot be attached per turn to OpenClaw. Configure it on your OpenClaw Gateway. This console cannot verify that it was.";

export const OPENCLAW_MCP_SKIP_NOTE =
  "Ontologiql MCP not attached per turn — OpenClaw ACP rejects per-session MCP servers. Configure MCP on the OpenClaw Gateway. This console cannot verify that configuration.";

/**
 * Read the ACP mode the agent selected during setup.
 * Codex docs: check the selected mode in the setup response before prompting.
 * https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/permissions.md
 */

export function selectedAcpSessionMode(result: {
  readonly modes?: unknown;
  readonly configOptions?: unknown;
}): string | null {
  if (result.modes && typeof result.modes === "object") {
    const current = (result.modes as { currentModeId?: unknown }).currentModeId;
    if (typeof current === "string" && current.trim()) return current.trim();
  }
  if (Array.isArray(result.configOptions)) {
    for (const option of result.configOptions) {
      if (!option || typeof option !== "object") continue;
      const row = option as { id?: unknown; currentValue?: unknown; value?: unknown };
      if (row.id !== "mode") continue;
      const value = typeof row.currentValue === "string" ? row.currentValue : row.value;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

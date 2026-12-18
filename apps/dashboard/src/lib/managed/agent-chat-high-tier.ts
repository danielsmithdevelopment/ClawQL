/**
 * Pure high-tier heuristic for Agent Chat permission prompts (Track B3 / C4).
 * Shared by server decide path and desktop client (no Node imports).
 */
export function isHighTierPermissionPrompt(prompt: string): boolean {
  return /\b(write|edit|delete|rm|bash|shell|exec|apply_patch|create_file|remove|push|pull request)\b/i.test(
    prompt
  );
}

/** Track C4 — parked open-PR args are always high-tier (git push). */
export function isOpenPullRequestArgumentsJson(raw: string | null | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown };
    return parsed.kind === "open_pull_request";
  } catch {
    return false;
  }
}

export function isHighTierAgentChatPermission(input: {
  readonly prompt: string;
  readonly argumentsJson?: string | null;
}): boolean {
  return (
    isHighTierPermissionPrompt(input.prompt) || isOpenPullRequestArgumentsJson(input.argumentsJson)
  );
}

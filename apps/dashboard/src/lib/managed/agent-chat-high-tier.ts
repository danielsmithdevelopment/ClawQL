/**
 * Pure high-tier heuristic for Agent Chat permission prompts (Track B3).
 * Shared by server decide path and desktop client (no Node imports).
 */
export function isHighTierPermissionPrompt(prompt: string): boolean {
  return /\b(write|edit|delete|rm|bash|shell|exec|apply_patch|create_file|remove)\b/i.test(prompt);
}

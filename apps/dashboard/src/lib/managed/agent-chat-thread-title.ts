/**
 * Scan titles for Agent Chat threads.
 * Stored titles used to be the first eight words of the prompt, so threads
 * that share an instruction prefix became indistinguishable.
 */

const INSTRUCTION_PREFIX = /^(do not|don't|never)\b/i;

export function legacyThreadTitleFromPrompt(prompt: string): string {
  const line = prompt.trim().split(/\s+/).slice(0, 8).join(" ");
  return line.length > 0 ? line : "Agent Chat session";
}

export function threadTitleFromPrompt(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, " ");
  if (!text) return "Agent Chat session";
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const kept = sentences.filter((sentence) => !INSTRUCTION_PREFIX.test(sentence));
  const chosen = (kept[0] ?? sentences[0] ?? text).replace(/[.!?]+$/, "");
  if (chosen.length <= 72) return chosen;
  return `${chosen.slice(0, 69).trimEnd()}…`;
}

export function threadPromptText(session: {
  readonly title: string;
  readonly messages?: readonly { readonly role: string; readonly text: string }[];
}): string {
  const first = session.messages?.find((message) => message.role === "operator")?.text?.trim();
  return first || session.title;
}

export function threadDisplayTitle(session: {
  readonly title: string;
  readonly messages?: readonly { readonly role: string; readonly text: string }[];
}): string {
  const prompt = threadPromptText(session);
  const derived = threadTitleFromPrompt(prompt);
  const legacy = legacyThreadTitleFromPrompt(prompt);
  const title = session.title.trim();
  const opening = prompt.split(/\s+/).slice(0, 4).join(" ").toLowerCase();
  const auto =
    !title ||
    title === prompt ||
    title === legacy ||
    title === derived ||
    prompt.startsWith(title.replace(/…$/, "")) ||
    (opening.length > 0 && title.toLowerCase().startsWith(opening));
  return auto ? derived : title;
}

/** Keep a derived title, and add a short id only when another listed thread would show the same words. */
export function threadListTitle(
  session: {
    readonly id: string;
    readonly title: string;
    readonly messages?: readonly { readonly role: string; readonly text: string }[];
  },
  peers: readonly {
    readonly id: string;
    readonly title: string;
    readonly messages?: readonly { readonly role: string; readonly text: string }[];
  }[]
): string {
  const base = threadDisplayTitle(session);
  const shared = peers.some((peer) => peer.id !== session.id && threadDisplayTitle(peer) === base);
  return shared ? `${base} · ${session.id.slice(-4)}` : base;
}

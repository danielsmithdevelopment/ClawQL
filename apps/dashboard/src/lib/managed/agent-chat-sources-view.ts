/**
 * T15 step 5 — Source citation parsing and Memory note deep-links for Agent Chat replies.
 *
 * Rules:
 * - Label sources "Notes given to the model" (never "verified" or prove model use).
 * - Only render `[n]` as a link when `n` matches an actual source in `sources`.
 * - Out-of-range markers like `[4]` when only 3 notes were given remain plain text.
 */
import type { ManagedAgentChatTurnSource } from "@/lib/managed/client";

export const NOTES_GIVEN_TO_MODEL_LABEL = "Notes given to the model";

export function sourcesToggleLabel(count: number): string {
  return count === 1 ? "Used 1 note" : `Used ${count} notes`;
}

export function memorySourceHref(
  source: Pick<ManagedAgentChatTurnSource, "notePath" | "page"> & {
    readonly location?: string | null;
    readonly snippet?: string | null;
  }
): string {
  const qs = new URLSearchParams();
  qs.set("note", source.notePath);
  if (typeof source.page === "number" && Number.isFinite(source.page)) {
    qs.set("page", String(source.page));
  }
  const loc = source.location?.trim();
  if (loc && !/^Page\s+\d+$/i.test(loc)) {
    qs.set("loc", loc.slice(0, 120));
  }
  const passage = source.snippet?.replace(/[…]+$/g, "").trim();
  const hash =
    passage && passage.length >= 4 ? `#passage=${encodeURIComponent(passage.slice(0, 140))}` : "";
  return `/memory?${qs.toString()}${hash}`;
}

/** Read `#passage=...` from a browser URL hash (never sent to the server). */
export function parsePassageFromHash(hash: string | null | undefined): string {
  const raw = (hash ?? "").replace(/^#/, "").trim();
  if (!raw) return "";
  const params = new URLSearchParams(raw);
  return params.get("passage")?.trim() ?? "";
}

export type MessageCitationSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "citation";
      readonly text: string;
      readonly source: ManagedAgentChatTurnSource;
      readonly href: string;
    };

export function parseMessageCitations(
  text: string,
  sources?: readonly ManagedAgentChatTurnSource[]
): MessageCitationSegment[] {
  if (!text) return [];
  if (!sources || sources.length === 0) {
    return [{ kind: "text", text }];
  }
  const byNumber = new Map<number, ManagedAgentChatTurnSource>();
  for (const src of sources) {
    if (src.n >= 1 && src.n <= sources.length && !byNumber.has(src.n)) {
      byNumber.set(src.n, src);
    }
  }
  if (byNumber.size === 0) {
    return [{ kind: "text", text }];
  }

  const out: MessageCitationSegment[] = [];
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === "text") {
      out[out.length - 1] = { kind: "text", text: prev.text + chunk };
    } else {
      out.push({ kind: "text", text: chunk });
    }
  };

  const re = /\[(\d+)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const num = Number.parseInt(match[1] ?? "", 10);
    const source = byNumber.get(num);
    if (start > lastIndex) {
      pushText(text.slice(lastIndex, start));
    }
    if (source) {
      out.push({
        kind: "citation",
        text: raw,
        source,
        href: memorySourceHref(source),
      });
    } else {
      // Out-of-range citation (e.g. [4] when only 3 notes were given) stays plain text.
      pushText(raw);
    }
    lastIndex = start + raw.length;
  }
  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }
  return out;
}

export function defaultSaveMemoryTitle(text: string, threadTitle?: string | null): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  const candidate = firstLine || threadTitle?.trim() || "Saved from Agent Chat";
  return candidate.length > 80 ? `${candidate.slice(0, 79).trimEnd()}…` : candidate;
}

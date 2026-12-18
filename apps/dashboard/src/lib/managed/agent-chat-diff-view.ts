/**
 * Client-safe diff presentation helpers (Track C2).
 * Keep Node/Effect imports out — used from "use client" UI.
 */

export type AgentChatDiffLayout = "unified" | "split";

export type DiffViewLine = {
  readonly kind: "context" | "add" | "remove" | "meta" | "placeholder";
  readonly text: string;
  readonly left?: string;
  readonly right?: string;
};

export function prepareDiffLines(
  diff: string,
  options: {
    readonly layout: AgentChatDiffLayout;
    readonly hideWhitespace?: boolean;
    readonly kind?: "text" | "binary" | "too_large";
  }
): readonly DiffViewLine[] {
  if (options.kind === "binary" || options.kind === "too_large") {
    return [{ kind: "placeholder", text: diff || "Binary or oversized file" }];
  }
  let lines = diff.split("\n");
  if (options.hideWhitespace) {
    lines = lines.filter((line) => {
      if (line.startsWith("+") && !line.startsWith("+++")) return line.slice(1).trim().length > 0;
      if (line.startsWith("-") && !line.startsWith("---")) return line.slice(1).trim().length > 0;
      return true;
    });
  }
  if (options.layout === "unified") {
    return lines.map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) {
        return { kind: "meta" as const, text: line };
      }
      if (line.startsWith("+")) return { kind: "add" as const, text: line };
      if (line.startsWith("-")) return { kind: "remove" as const, text: line };
      return { kind: "context" as const, text: line };
    });
  }

  const rows: DiffViewLine[] = [];
  const removes: string[] = [];
  const adds: string[] = [];
  const flush = () => {
    const max = Math.max(removes.length, adds.length);
    for (let i = 0; i < max; i += 1) {
      rows.push({
        kind: "context",
        text: "",
        left: removes[i],
        right: adds[i],
      });
    }
    removes.length = 0;
    adds.length = 0;
  };
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      flush();
      rows.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("-")) {
      removes.push(line.slice(1));
      continue;
    }
    if (line.startsWith("+")) {
      adds.push(line.slice(1));
      continue;
    }
    flush();
    rows.push({ kind: "context", text: line, left: line, right: line });
  }
  flush();
  return rows;
}

export function changeStatusLabel(status: string, renamedFrom?: string | null): string {
  if (status === "renamed") {
    return renamedFrom ? `renamed from ${renamedFrom}` : "renamed";
  }
  return status;
}

/**
 * Pure passage matching helper for PDF page text items (T16 step 7).
 * Returns indices of text items matching the cited passage, or `[]` when not found.
 */

function normalizeTokenText(text: string): string {
  return text.toLowerCase().replace(/[…]+/g, " ").replace(/\s+/g, " ").trim();
}

export function findPassageMatchIndices(
  items: readonly string[],
  passage: string | null | undefined
): number[] {
  const needleFull = normalizeTokenText(passage ?? "");
  if (!needleFull || items.length === 0) return [];

  // Build normalized concatenated page string with character -> item-index map.
  const chars: string[] = [];
  const itemAtChar: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const piece = normalizeTokenText(items[i] ?? "");
    if (!piece) continue;
    if (chars.length > 0) {
      chars.push(" ");
      itemAtChar.push(-1);
    }
    for (let c = 0; c < piece.length; c++) {
      chars.push(piece[c]!);
      itemAtChar.push(i);
    }
  }
  const haystack = chars.join("");
  if (!haystack) return [];

  // Try exact full passage first, then fall back to the longest distinctive 6-word window.
  const candidates: string[] = [needleFull];
  const words = needleFull.split(" ").filter((w) => w.length > 0);
  if (words.length > 6) {
    candidates.push(words.slice(0, 8).join(" "));
    candidates.push(words.slice(0, 5).join(" "));
  } else if (words.length > 3) {
    candidates.push(words.slice(0, 4).join(" "));
  }

  for (const needle of candidates) {
    if (needle.length < 4) continue;
    const hit = haystack.indexOf(needle);
    if (hit === -1) continue;
    const matched = new Set<number>();
    for (let pos = hit; pos < hit + needle.length && pos < itemAtChar.length; pos++) {
      const idx = itemAtChar[pos];
      if (idx !== undefined && idx >= 0) matched.add(idx);
    }
    if (matched.size > 0) {
      return [...matched].sort((a, b) => a - b);
    }
  }

  return [];
}

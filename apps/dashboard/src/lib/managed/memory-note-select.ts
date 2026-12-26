/**
 * Exact-path note selection for `/memory?note=<path>` source links (T15 step 5).
 * Never silently falls back to the first note in the list when a requested note is
 * missing, outside the initial list slice, or unreadable.
 */
import type { ManagedMemoryResult } from "@/lib/managed/live/memory";

export const MEMORY_NOTE_UNAVAILABLE_MESSAGE = "This note is not available.";

export function resolveSelectedMemoryNote(input: {
  readonly results: readonly ManagedMemoryResult[];
  readonly selectedId: string | null;
  readonly directNote: ManagedMemoryResult | null;
  readonly requestedNoteId: string | null;
  readonly noteUnavailable: boolean;
}): ManagedMemoryResult | null {
  if (input.noteUnavailable) return null;
  if (input.selectedId) {
    const fromList = input.results.find((row) => row.id === input.selectedId);
    if (fromList) return fromList;
    if (input.directNote && input.directNote.id === input.selectedId) {
      return input.directNote;
    }
    if (input.requestedNoteId && input.selectedId === input.requestedNoteId) {
      return null;
    }
  }
  if (input.requestedNoteId) {
    return input.directNote ?? null;
  }
  return input.results[0] ?? null;
}

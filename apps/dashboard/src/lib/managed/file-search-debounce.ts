/**
 * Debounce helper for workspace file search inputs so typing rapidly sends
 * a single control request to the paired runner after the user pauses.
 */
export const FILE_SEARCH_DEBOUNCE_MS = 300;

export type FileSearchDebouncer = {
  readonly schedule: (query: string) => void;
  readonly flush: (query: string) => void;
  readonly cancel: () => void;
};

export function createFileSearchDebouncer(
  onSearch: (query: string) => void,
  delayMs: number = FILE_SEARCH_DEBOUNCE_MS
): FileSearchDebouncer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    schedule(query: string): void {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        onSearch(query);
      }, delayMs);
    },
    flush(query: string): void {
      cancel();
      onSearch(query);
    },
    cancel,
  };
}

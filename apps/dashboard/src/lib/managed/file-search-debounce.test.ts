import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FILE_SEARCH_DEBOUNCE_MS,
  createFileSearchDebouncer,
} from "@/lib/managed/file-search-debounce";

describe("file search debouncer (300ms)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires only 1 fetch after 300ms when typing "abc" rapidly', () => {
    expect(FILE_SEARCH_DEBOUNCE_MS).toBe(300);
    const fetches: string[] = [];
    const debouncer = createFileSearchDebouncer((query) => {
      fetches.push(query);
    });

    debouncer.schedule("a");
    vi.advanceTimersByTime(50);
    debouncer.schedule("ab");
    vi.advanceTimersByTime(50);
    debouncer.schedule("abc");

    vi.advanceTimersByTime(299);
    expect(fetches).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(fetches).toEqual(["abc"]);

    vi.advanceTimersByTime(1_000);
    expect(fetches).toEqual(["abc"]);
  });

  it("flushes immediately on Enter and cancels any pending timer", () => {
    const fetches: string[] = [];
    const debouncer = createFileSearchDebouncer((query) => {
      fetches.push(query);
    });

    debouncer.schedule("ab");
    vi.advanceTimersByTime(100);
    debouncer.flush("abc");
    expect(fetches).toEqual(["abc"]);

    vi.advanceTimersByTime(500);
    expect(fetches).toEqual(["abc"]);
  });

  it("cancels pending searches cleanly on unmount", () => {
    const fetches: string[] = [];
    const debouncer = createFileSearchDebouncer((query) => {
      fetches.push(query);
    });

    debouncer.schedule("abc");
    vi.advanceTimersByTime(150);
    debouncer.cancel();

    vi.advanceTimersByTime(500);
    expect(fetches).toEqual([]);
  });
});

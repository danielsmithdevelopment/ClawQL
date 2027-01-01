import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isManagedHomePath,
  peekManagedHomePrefetch,
  prefetchManagedHome,
  readResolvedManagedHome,
  takeManagedHomePrefetch,
  resetManagedHomePrefetchForTests,
} from "@/lib/managed/home-prefetch";

afterEach(() => {
  resetManagedHomePrefetchForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("managed home prefetch", () => {
  it("treats only the console home path as the home handoff", () => {
    expect(isManagedHomePath("/")).toBe(true);
    expect(isManagedHomePath("/?from=login")).toBe(true);
    expect(isManagedHomePath("/review")).toBe(false);
  });

  it("starts the home requests once and reuses that result", async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ url }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const first = prefetchManagedHome();
    const second = prefetchManagedHome();
    expect(second).toBe(first);
    expect(peekManagedHomePrefetch()).toBe(first);

    await first;
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls.map((call) => call[0]).sort()).toEqual([
      "/api/managed/audit",
      "/api/managed/gateway",
      "/api/managed/onboarding",
      "/api/managed/review",
      "/api/managed/usage",
    ]);
  });

  it("gives Home the sign-in data once, then makes later visits load again", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    );
    const atSignIn = prefetchManagedHome();
    const bundle = await atSignIn;
    expect(readResolvedManagedHome()).toBe(bundle);

    expect(takeManagedHomePrefetch()).toBe(atSignIn);
    expect(readResolvedManagedHome()).toBeNull();
    expect(takeManagedHomePrefetch()).toBeNull();

    expect(prefetchManagedHome()).not.toBe(atSignIn);
  });
});

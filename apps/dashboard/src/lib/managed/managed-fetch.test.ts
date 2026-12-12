import { afterEach, describe, expect, it, vi } from "vitest";

import { managedFetch } from "./managed-fetch";

describe("managedFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("redirects to /login?next=… on 401", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: {
        pathname: "/settings",
        search: "",
        assign,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Authentication required" }), { status: 401 })
      )
    );

    const res = await managedFetch("/api/managed/security-keys");
    expect(res.status).toBe(401);
    expect(assign).toHaveBeenCalledWith("/login?next=%2Fsettings");
  });

  it("skips redirect when redirectOn401 is false", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/login", search: "", assign },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "bad" }), { status: 401 }))
    );

    await managedFetch("/api/auth/login", { redirectOn401: false, method: "POST" });
    expect(assign).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vitest";

import { isAuthPublicPath, safeNextPath } from "./auth-paths";

describe("auth-paths", () => {
  it("marks login / logout / reset / callback / confirm public", () => {
    expect(isAuthPublicPath("/login")).toBe(true);
    expect(isAuthPublicPath("/logout")).toBe(true);
    expect(isAuthPublicPath("/auth/reset")).toBe(true);
    expect(isAuthPublicPath("/auth/callback")).toBe(true);
    expect(isAuthPublicPath("/auth/confirm")).toBe(true);
    expect(isAuthPublicPath("/api/auth/login")).toBe(true);
    expect(isAuthPublicPath("/profile")).toBe(false);
  });

  it("rejects open redirects in next=", () => {
    expect(safeNextPath("https://evil.example/x")).toBe("/");
    expect(safeNextPath("//evil.example")).toBe("/");
    expect(safeNextPath("/login")).toBe("/");
    expect(safeNextPath("/profile")).toBe("/profile");
    expect(safeNextPath("/review?tab=1")).toBe("/review?tab=1");
  });
});

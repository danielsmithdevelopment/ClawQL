import { describe, expect, it } from "vitest";

import { isAuthPublicPath, safeNextPath } from "./auth-paths";

const ORIGIN = "https://cloud.ontologiql.com";

describe("auth-paths", () => {
  it("marks login / logout / reset / callback / confirm public", () => {
    expect(isAuthPublicPath("/login")).toBe(true);
    expect(isAuthPublicPath("/logout")).toBe(true);
    expect(isAuthPublicPath("/auth/reset")).toBe(true);
    expect(isAuthPublicPath("/auth/callback")).toBe(true);
    expect(isAuthPublicPath("/auth/confirm")).toBe(true);
    expect(isAuthPublicPath("/api/auth/login")).toBe(true);
    expect(isAuthPublicPath("/v1/chat/completions")).toBe(true);
    expect(isAuthPublicPath("/events/inbound/stripe")).toBe(true);
    expect(isAuthPublicPath("/sw.js")).toBe(true);
    expect(isAuthPublicPath("/manifest.webmanifest")).toBe(true);
    expect(isAuthPublicPath("/profile")).toBe(false);
    expect(isAuthPublicPath("/agent-chat/guest")).toBe(true);
    expect(isAuthPublicPath("/api/managed/agent-chat/guest")).toBe(true);
    expect(isAuthPublicPath("/agent-chat")).toBe(false);
  });

  it("rejects open redirects in next=", () => {
    expect(safeNextPath("https://evil.example/x", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("//evil.example", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/login", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/profile", "/", ORIGIN)).toBe("/profile");
    expect(safeNextPath("/review?tab=1", "/", ORIGIN)).toBe("/review?tab=1");
  });

  it("rejects backslash, percent-encoded backslash, tab, and newline open redirects", () => {
    expect(safeNextPath("/\\evil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/\\\\evil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/%5Cevil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/%5c/evil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/\t/evil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/\n/evil.com", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("/%09/evil.com", "/", ORIGIN)).toBe("/");
  });

  it("rejects absolute foreign URLs and protocol-relative hosts", () => {
    expect(safeNextPath("https://evil.com/phish", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("http://evil.com/", "/", ORIGIN)).toBe("/");
    expect(safeNextPath("//evil.com", "/", ORIGIN)).toBe("/");
  });
});

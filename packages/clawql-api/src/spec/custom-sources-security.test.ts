import { describe, expect, it } from "vitest";

import { Effect } from "effect";
import {
  assertSafeSourceFetchUrl,
  assertSafeSourceId,
  assertSafeSourceIdEffect,
  isReservedSourceId,
  resolveSafePathUnder,
  resolveSafeSourceCachePath,
} from "./custom-sources-security.js";
import { slugifySourceId } from "./custom-sources-types.js";

describe("custom-sources-security", () => {
  it("assertSafeSourceId rejects traversal", () => {
    expect(() => assertSafeSourceId("../etc")).toThrow();
    expect(() => assertSafeSourceId("a/b")).toThrow();
    expect(assertSafeSourceId("my-api")).toBe("my-api");
  });

  it("assertSafeSourceId rejects IFC-reserved ids (label squatting)", () => {
    expect(() => assertSafeSourceId("public")).toThrow(/reserved/i);
    expect(() => assertSafeSourceId("clawql")).toThrow(/reserved/i);
    expect(() => assertSafeSourceId("clawql-notes")).toThrow(/reserved/i);
    expect(() => assertSafeSourceId("clawql-web-scraper")).toThrow(/reserved/i);
    expect(() => assertSafeSourceId("source-github")).toThrow(/reserved/i);
  });

  it("isReservedSourceId normalises NFKC, case, and underscores", () => {
    expect(isReservedSourceId("Clawql_Memory")).toBe(true);
    expect(isReservedSourceId("CLAWQL-memory")).toBe(true);
    expect(isReservedSourceId("my_api")).toBe(false);
  });

  it("assertSafeSourceIdEffect fails on reserved ids and succeeds on safe ids", async () => {
    await expect(Effect.runPromise(assertSafeSourceIdEffect("clawql-memory"))).rejects.toThrow(
      /reserved/i
    );
    await expect(Effect.runPromise(assertSafeSourceIdEffect("my-api"))).resolves.toBe("my-api");
  });

  it("slugifySourceId returns safe ids", () => {
    expect(slugifySourceId("My API v2")).toBe("my-api-v2");
    expect(slugifySourceId("!!!")).toBe("custom");
  });

  it("assertSafeSourceFetchUrl blocks private hosts", () => {
    expect(() => assertSafeSourceFetchUrl("http://127.0.0.1/spec.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://localhost/openapi.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://172.16.5.1/openapi.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://169.254.169.254/latest")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::1]/openapi.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::]/openapi.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::ffff:127.0.0.1]/openapi.json")).toThrow();
    // Node dns form of IPv4-mapped loopback
    expect(() => assertSafeSourceFetchUrl("https://[::ffff:7f00:1]/openapi.json")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://100.64.1.1/openapi.json")).toThrow();
    const u = assertSafeSourceFetchUrl("https://example.com/openapi.json");
    expect(u.hostname).toBe("example.com");
  });

  it("resolveSafePathUnder rejects traversal", () => {
    const home = "/tmp/clawql-home";
    expect(resolveSafePathUnder(home, "sources/my-api/openapi.json")).toBe(
      "/tmp/clawql-home/sources/my-api/openapi.json"
    );
    expect(() => resolveSafePathUnder(home, "../etc/passwd")).toThrow();
  });

  it("resolveSafeSourceCachePath refuses leaving sources/<id>/", () => {
    const home = "/tmp/clawql-home";
    expect(resolveSafeSourceCachePath(home, "my-api", "sources/my-api/openapi.json")).toBe(
      "/tmp/clawql-home/sources/my-api/openapi.json"
    );
    expect(() => resolveSafeSourceCachePath(home, "my-api", "sources/../vault/x")).toThrow();
    expect(() =>
      resolveSafeSourceCachePath(home, "my-api", "sources/my-api/../Auth/keys.json")
    ).toThrow();
  });
});

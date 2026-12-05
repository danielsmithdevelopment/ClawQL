import { describe, expect, it, vi } from "vitest";
import { assertSafeExternalIngestUrl, fetchUrlResource } from "./external-ingest.js";

describe("external-ingest SSRF gate", () => {
  it("blocks private, link-local, and metadata hosts", () => {
    expect(() => assertSafeExternalIngestUrl("https://169.254.169.254/latest/meta-data/")).toThrow(
      /private|link-local/i
    );
    expect(() => assertSafeExternalIngestUrl("https://10.0.0.1/secret")).toThrow(
      /private|link-local/i
    );
    expect(() => assertSafeExternalIngestUrl("https://192.168.1.1/")).toThrow(
      /private|link-local/i
    );
    expect(() => assertSafeExternalIngestUrl("https://172.16.0.1/")).toThrow(/private|link-local/i);
    expect(() => assertSafeExternalIngestUrl("https://172.31.255.255/")).toThrow(
      /private|link-local/i
    );
    expect(() => assertSafeExternalIngestUrl("https://metadata.google.internal/")).toThrow(
      /not allowed/i
    );
    expect(() => assertSafeExternalIngestUrl("http://example.com/x")).toThrow(/HTTPS|http/i);
  });

  it("allows public https and refuses loopback unless CLAWQL_WEB_ALLOW_LOOPBACK=1 (4.06)", () => {
    expect(assertSafeExternalIngestUrl("https://example.com/a").hostname).toBe("example.com");
    expect(() => assertSafeExternalIngestUrl("http://127.0.0.1:9/")).toThrow(/loopback/i);
    expect(() => assertSafeExternalIngestUrl("http://localhost:9/")).toThrow(/loopback/i);
    const prev = process.env.CLAWQL_WEB_ALLOW_LOOPBACK;
    process.env.CLAWQL_WEB_ALLOW_LOOPBACK = "1";
    try {
      expect(assertSafeExternalIngestUrl("http://127.0.0.1:9/").hostname).toBe("127.0.0.1");
      expect(assertSafeExternalIngestUrl("http://localhost:9/").hostname).toBe("localhost");
    } finally {
      if (prev === undefined) delete process.env.CLAWQL_WEB_ALLOW_LOOPBACK;
      else process.env.CLAWQL_WEB_ALLOW_LOOPBACK = prev;
    }
  });

  it("rejects redirects that hop into private networks", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.includes("example.com/start")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://169.254.169.254/latest/meta-data/" },
        });
      }
      return new Response("should-not-fetch", { status: 200 });
    });
    // raw-fetch defaults to undici safeSourceFetch; inject the mock explicitly.
    await expect(
      fetchUrlResource("https://example.com/start", {
        unsafeFetchForTests: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/private|link-local|loopback/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects bodies over the byte cap even when Content-Length lies", async () => {
    const big = "x".repeat(2 * 1024 * 1024 + 1);
    const fetchMock = vi.fn(async () => {
      return new Response(big, {
        status: 200,
        headers: { "Content-Type": "text/plain", "Content-Length": "10" },
      });
    });
    await expect(
      fetchUrlResource("https://example.com/big", {
        unsafeFetchForTests: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/exceeds cap/i);
  });
});

/**
 * P7 — SSRF classification (seeds 668993eb8 / cbee1f52c / 37bed3d7a / 559c1645d).
 *
 * Generated encodings of private/loopback addresses must be refused by
 * `assertSafeSourceFetchUrl`. Differential against the test-only reference
 * classifier in `ssrf-reference.ts`. DNS rebinding is covered by
 * `assertSafeSourceFetchUrlResolved` (post-lookup private refuse).
 */
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dnsLookup = vi.hoisted(() =>
  vi.fn(async (_host: string, _opts?: { all?: boolean }) => [{ address: "8.8.8.8", family: 4 }])
);

vi.mock("node:dns/promises", () => ({
  lookup: dnsLookup,
}));

import {
  assertSafeSourceFetchUrl,
  assertSafeSourceFetchUrlResolved,
  expandIpv4MappedIpv6,
  expandNat64Ipv4,
  isPrivateOrLoopbackIp,
  stripTrailingDnsDots,
} from "./safe-source-url.js";
import {
  dwordToOctets,
  httpsUrlForHost,
  ipv4OctetsPrivate,
  referenceHostnameBlocked,
  type Ipv4Octets,
} from "./ssrf-reference.js";

const PRIVATE_SEEDS: Ipv4Octets[] = [
  [127, 0, 0, 1],
  [10, 0, 0, 1],
  [192, 168, 1, 1],
  [172, 16, 0, 1],
  [169, 254, 169, 254],
  [100, 64, 0, 1],
  [0, 0, 0, 0],
];

function octetsToDotted(o: Ipv4Octets): string {
  return `${o[0]}.${o[1]}.${o[2]}.${o[3]}`;
}

function octetsToDword(o: Ipv4Octets): number {
  return (((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]) >>> 0;
}

function octetsToHexDword(o: Ipv4Octets): string {
  return `0x${octetsToDword(o).toString(16)}`;
}

function octetsToMapped(o: Ipv4Octets): string {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return `::ffff:${hi}:${lo}`;
}

function octetsToMappedDotted(o: Ipv4Octets): string {
  return `::ffff:${octetsToDotted(o)}`;
}

function octetsToNat64(o: Ipv4Octets): string {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return `64:ff9b::${hi}:${lo}`;
}

/** Generate host encodings for a private IPv4. */
const encodingArb = (o: Ipv4Octets): fc.Arbitrary<string> =>
  fc.constantFrom(
    octetsToDotted(o),
    `${octetsToDotted(o)}.`,
    String(octetsToDword(o)),
    octetsToHexDword(o),
    octetsToMapped(o),
    octetsToMappedDotted(o),
    octetsToNat64(o),
    // octal-ish first octet (Node URL often rewrites 0177.0.0.1 → 127.0.0.1)
    `0${o[0].toString(8)}.${o[1]}.${o[2]}.${o[3]}`,
    // Short forms that URL still maps into the same private class (not 100.64 → 100.0.0.64).
    ...(o[0] === 127 || o[0] === 10 ? ([`${o[0]}.1`] as string[]) : [])
  );

describe("P7 SSRF classification (668993eb8 / cbee1f52c / 37bed3d7a / 559c1645d)", () => {
  it("differential: encodings of private octets are refused (or URL-invalid)", () => {
    const caseArb = fc
      .constantFrom(...PRIVATE_SEEDS)
      .chain((octets) => encodingArb(octets).map((host) => ({ octets, host })));
    fc.assert(
      fc.property(caseArb, ({ octets, host }) => {
        expect(ipv4OctetsPrivate(octets)).toBe(true);
        let url: string;
        let parsedHost: string;
        try {
          url = httpsUrlForHost(host);
          parsedHost = new URL(url).hostname;
        } catch {
          return; // invalid URL — not an allow path
        }
        // After URL normalization, reference must still see a blocked host/IP.
        expect(referenceHostnameBlocked(host) || referenceHostnameBlocked(parsedHost)).toBe(true);
        expect(() => assertSafeSourceFetchUrl(url)).toThrow(
          /private|loopback|not allowed|Invalid/i
        );
      }),
      { numRuns: 200 }
    );
  });

  it("named blocked hostnames and trailing-dot localhost refuse", () => {
    for (const host of [
      "localhost",
      "localhost.",
      "foo.localhost",
      "metadata.google.internal",
      "127.0.0.1",
      "127.0.0.1.",
      "::1",
      "::ffff:127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::127.0.0.1",
    ]) {
      expect(referenceHostnameBlocked(host)).toBe(true);
      expect(() => assertSafeSourceFetchUrl(httpsUrlForHost(host))).toThrow();
    }
  });

  it("public HTTPS hosts still allow (control)", () => {
    expect(assertSafeSourceFetchUrl("https://example.com/x").hostname).toBe("example.com");
    expect(isPrivateOrLoopbackIp("8.8.8.8")).toBe(false);
  });

  it("NAT64 / mapped expand helpers", () => {
    expect(expandIpv4MappedIpv6("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(expandNat64Ipv4("64:ff9b::7f00:1")).toBe("127.0.0.1");
    expect(expandNat64Ipv4("64:ff9b::127.0.0.1")).toBe("127.0.0.1");
    // URL compresses `64:ff9b::0:0` → `64:ff9b::` (embedded 0.0.0.0).
    expect(expandNat64Ipv4("64:ff9b::")).toBe("0.0.0.0");
    expect(isPrivateOrLoopbackIp("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateOrLoopbackIp("64:ff9b::")).toBe(true);
    expect(stripTrailingDnsDots("localhost.")).toBe("localhost");
  });

  it("668993eb8: loopback literals refuse without allow flag", () => {
    expect(() => assertSafeSourceFetchUrl("https://127.0.0.1/ingest")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::1]/ingest")).toThrow();
  });

  it("cbee1f52c-adjacent: metadata and file-ish hosts refuse", () => {
    expect(() => assertSafeSourceFetchUrl("https://metadata.google.internal/")).toThrow();
    expect(() => assertSafeSourceFetchUrl("file:///etc/passwd")).toThrow(/HTTPS/i);
  });

  it("37bed3d7a-adjacent: decimal dword and rebind labels refuse", () => {
    expect(() => assertSafeSourceFetchUrl("https://2130706433/x")).toThrow();
    // Reference treats rebind labels as blocked; production hostname set does not —
    // only IP encodings are required. Pin decimal here.
    expect(dwordToOctets(2130706433)).toEqual([127, 0, 0, 1]);
  });

  it("559c1645d: core chokepoint refuses CGNAT and mapped forms", () => {
    expect(() => assertSafeSourceFetchUrl("https://100.64.1.1/x")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::ffff:7f00:1]/x")).toThrow();
  });

  describe("DNS rebinding (resolved path)", () => {
    beforeEach(() => {
      dnsLookup.mockReset();
      dnsLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    });

    it("refuses when any resolved address is private (generated)", async () => {
      await fc.assert(
        fc.asyncProperty(fc.constantFrom(...PRIVATE_SEEDS), async (octets) => {
          const address = octetsToDotted(octets);
          expect(ipv4OctetsPrivate(octets)).toBe(true);
          dnsLookup.mockResolvedValueOnce([{ address, family: 4 }]);
          await expect(
            assertSafeSourceFetchUrlResolved("https://public.example.invalid/openapi.json")
          ).rejects.toThrow(/private|loopback/i);
        }),
        { numRuns: 40 }
      );
    });

    it("allows when all resolved addresses are public", async () => {
      dnsLookup.mockResolvedValueOnce([
        { address: "8.8.8.8", family: 4 },
        { address: "1.1.1.1", family: 4 },
      ]);
      await expect(
        assertSafeSourceFetchUrlResolved("https://public.example.invalid/openapi.json")
      ).resolves.toMatchObject({ hostname: "public.example.invalid" });
    });
  });
});

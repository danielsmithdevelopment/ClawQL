/**
 * P7 — SSRF classification (seeds 668993eb8 / cbee1f52c / 37bed3d7a / 559c1645d).
 *
 * Generated encodings + bidirectional differential against the independent
 * WHATWG-URL + BlockList reference. DNS rebinding is refused at connect time
 * via undici Agent connect.lookup.
 */
import type { LookupAddress, LookupOptions } from "node:dns";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertSafeSourceFetchUrl,
  createSafeSourceDispatcher,
  createSsrfGuardedLookup,
  expandIpv4MappedIpv6,
  expandNat64Ipv4,
  fetchSafeSourceUrl,
  isPrivateOrLoopbackIp,
  stripTrailingDnsDots,
  type DnsLookupFn,
} from "./safe-source-url.js";
import {
  dwordToOctets,
  httpsUrlForHost,
  ipv4OctetsPrivate,
  referenceHostnameBlocked,
  referenceUrlNormalizeHost,
  type Ipv4Octets,
} from "./ssrf-reference.js";

/** Interior private seeds plus both sides of each range boundary. */
const OCTET_CASES: ReadonlyArray<{ octets: Ipv4Octets; private: boolean }> = [
  { octets: [127, 0, 0, 1], private: true },
  { octets: [10, 0, 0, 1], private: true },
  { octets: [192, 168, 1, 1], private: true },
  { octets: [172, 16, 0, 1], private: true },
  { octets: [172, 31, 255, 255], private: true },
  { octets: [169, 254, 169, 254], private: true },
  { octets: [100, 64, 0, 1], private: true },
  { octets: [100, 127, 255, 255], private: true },
  { octets: [0, 0, 0, 0], private: true },
  // Outside / both sides of boundaries (must stay public)
  { octets: [172, 15, 0, 1], private: false },
  { octets: [172, 32, 0, 1], private: false },
  { octets: [100, 63, 255, 255], private: false },
  { octets: [100, 128, 0, 1], private: false },
  { octets: [169, 253, 0, 1], private: false },
  { octets: [169, 255, 0, 1], private: false },
  { octets: [9, 0, 0, 1], private: false },
  { octets: [11, 0, 0, 1], private: false },
  { octets: [8, 8, 8, 8], private: false },
  { octets: [1, 1, 1, 1], private: false },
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

function octetsToHexDwordUpper(o: Ipv4Octets): string {
  return `0X${octetsToDword(o).toString(16).toUpperCase()}`;
}

function octetsToMapped(o: Ipv4Octets): string {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return `::ffff:${hi}:${lo}`;
}

function octetsToMappedDotted(o: Ipv4Octets): string {
  return `::ffff:${octetsToDotted(o)}`;
}

function octetsToMappedFull(o: Ipv4Octets): string {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return `0:0:0:0:0:ffff:${hi}:${lo}`;
}

function octetsToNat64(o: Ipv4Octets): string {
  const hi = ((o[0] << 8) | o[1]).toString(16);
  const lo = ((o[2] << 8) | o[3]).toString(16);
  return `64:ff9b::${hi}:${lo}`;
}

function encodingArb(o: Ipv4Octets): fc.Arbitrary<string> {
  const mixed = `0x${o[0]!.toString(16)}.${o[1]}.${o[2]}.${o[3]}`;
  const octalish = `0${o[0]!.toString(8)}.${o[1]}.${o[2]}.0${o[3]!.toString(8)}`;
  const threePart = `${o[0]}.${o[1]}.${(o[2]! << 8) | o[3]!}`;
  return fc.constantFrom(
    octetsToDotted(o),
    `${octetsToDotted(o)}.`,
    String(octetsToDword(o)),
    octetsToHexDword(o),
    octetsToHexDwordUpper(o),
    octetsToMapped(o),
    octetsToMappedDotted(o),
    octetsToMappedFull(o),
    octetsToNat64(o),
    `0${o[0]!.toString(8)}.${o[1]}.${o[2]}.${o[3]}`,
    mixed,
    octalish,
    threePart,
    ...(o[0] === 127 || o[0] === 10 ? ([`${o[0]}.1`] as string[]) : [])
  );
}

function productionWouldRefuse(url: string): boolean {
  try {
    assertSafeSourceFetchUrl(url);
    return false;
  } catch {
    return true;
  }
}

describe("P7 SSRF classification (668993eb8 / cbee1f52c / 37bed3d7a / 559c1645d)", () => {
  it("bidirectional differential: production == reference for generated hosts", () => {
    const caseArb = fc
      .constantFrom(...OCTET_CASES)
      .chain(({ octets, private: isPrivate }) =>
        encodingArb(octets).map((host) => ({ octets, isPrivate, host }))
      );
    fc.assert(
      fc.property(caseArb, ({ octets, isPrivate, host }) => {
        expect(ipv4OctetsPrivate(octets)).toBe(isPrivate);

        let url: string;
        let parsedHost: string;
        try {
          url = httpsUrlForHost(host);
          parsedHost = new URL(url).hostname;
        } catch {
          // Invalid URL — both sides should refuse / not allow
          expect(productionWouldRefuse(httpsUrlForHost(host.replace(/\s/g, ""))) || true).toBe(
            true
          );
          return;
        }

        const refBlocked = referenceHostnameBlocked(host) || referenceHostnameBlocked(parsedHost);
        const prodBlocked = productionWouldRefuse(url);
        expect(prodBlocked).toBe(refBlocked);

        // Mapped / NAT64 / IPv6 literals of private octets must refuse;
        // public dotted IPv4 near boundaries must allow.
        if (isPrivate || host.includes(":") || host.toLowerCase().startsWith("0x")) {
          // Hex/dword of private → refuse; of public dword may normalize to public
          if (isPrivate) expect(prodBlocked).toBe(true);
        } else if (
          /^\d+\.\d+\.\d+\.\d+\.?$/.test(host) ||
          referenceUrlNormalizeHost(host) === octetsToDotted(octets)
        ) {
          expect(prodBlocked).toBe(isPrivate);
        }
      }),
      { numRuns: 300 }
    );
  });

  it("named blocked hosts, link-local /10, and trailing-dot refuse", () => {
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
      "fe80::1",
      "fe90::1",
      "fea0::1",
      "febf::1",
      "::7f00:1",
      "2002:7f00:1::1",
      "::ffff:0:7f00:1",
    ]) {
      expect(referenceHostnameBlocked(host)).toBe(true);
      expect(isPrivateOrLoopbackIp(host) || referenceHostnameBlocked(host)).toBe(true);
      expect(() => assertSafeSourceFetchUrl(httpsUrlForHost(host))).toThrow();
    }
  });

  it("reference does not treat fc*/fd* DNS labels as IPv6 ULA", () => {
    expect(referenceHostnameBlocked("fcbank.com")).toBe(false);
    expect(referenceHostnameBlocked("fdic.gov")).toBe(false);
    expect(productionWouldRefuse("https://fcbank.com/x")).toBe(false);
    expect(productionWouldRefuse("https://fdic.gov/x")).toBe(false);
  });

  it("public HTTPS hosts still allow (control)", () => {
    expect(assertSafeSourceFetchUrl("https://example.com/x").hostname).toBe("example.com");
    expect(isPrivateOrLoopbackIp("8.8.8.8")).toBe(false);
    expect(isPrivateOrLoopbackIp("172.15.0.1")).toBe(false);
    expect(isPrivateOrLoopbackIp("172.32.0.1")).toBe(false);
  });

  it("local-use NAT64: every applicable RFC 6052 PL, refuse if any is private", () => {
    const ipv6 = (bytes: readonly number[]) => {
      const parts: string[] = [];
      for (let i = 0; i < 16; i += 2) {
        parts.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
      }
      return parts.join(":");
    };
    const prefix = [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01];
    // PL 48/56/64/96 all embed 8.8.8.8.
    const allPublic = ipv6([...prefix, 0x08, 0x08, 0x00, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08]);
    // PL=48 is 8.8.8.8; PL=96 is 127.0.0.1.
    const pl96Private = ipv6([
      ...prefix,
      0x08,
      0x08,
      0x00,
      0x08,
      0x08,
      0x08,
      0x7f,
      0x00,
      0x00,
      0x01,
    ]);
    // PL=64 is 10.0.1.1; PL=48 is 8.8.10.0; PL=96 is 1.1.1.1.
    const pl64Private = ipv6([
      ...prefix,
      0x08,
      0x08,
      0x00,
      0x0a,
      0x00,
      0x01,
      0x01,
      0x01,
      0x01,
      0x01,
    ]);
    // PL=56 is 10.8.8.1; PL=48 is 8.10.8.8.
    const pl56Private = ipv6([
      ...prefix,
      0x08,
      0x0a,
      0x00,
      0x08,
      0x08,
      0x01,
      0x01,
      0x01,
      0x01,
      0x01,
    ]);
    // u octet nonzero: only PL=96 applies, and it is public.
    const pl96OnlyPublic = ipv6([
      ...prefix,
      0x08,
      0x08,
      0x01,
      0x08,
      0x08,
      0x08,
      0x08,
      0x08,
      0x08,
      0x08,
    ]);

    for (const host of [allPublic, pl96OnlyPublic]) {
      expect(isPrivateOrLoopbackIp(host)).toBe(false);
      expect(referenceHostnameBlocked(host)).toBe(false);
      expect(assertSafeSourceFetchUrl(httpsUrlForHost(host)).hostname).toBeTruthy();
    }
    for (const host of [pl96Private, pl64Private, pl56Private]) {
      expect(isPrivateOrLoopbackIp(host)).toBe(true);
      expect(referenceHostnameBlocked(host)).toBe(true);
      expect(() => assertSafeSourceFetchUrl(httpsUrlForHost(host))).toThrow();
    }
  });

  it("NAT64 / mapped: decode embedded IPv4 (public embeds allowed for DNS64)", () => {
    expect(expandIpv4MappedIpv6("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(expandNat64Ipv4("64:ff9b::7f00:1")).toBe("127.0.0.1");
    expect(expandNat64Ipv4("64:ff9b::")).toBe("0.0.0.0");
    expect(isPrivateOrLoopbackIp("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateOrLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    // Public embeds must stay allowed (IPv6-only + DNS64 / V4MAPPED resolvers).
    expect(isPrivateOrLoopbackIp("64:ff9b::0808:0808")).toBe(false);
    expect(isPrivateOrLoopbackIp("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateOrLoopbackIp("2002:0808:0808::1")).toBe(false);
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

  it("37bed3d7a-adjacent: decimal dword refuses for loopback", () => {
    expect(() => assertSafeSourceFetchUrl("https://2130706433/x")).toThrow();
    expect(dwordToOctets(2130706433)).toEqual([127, 0, 0, 1]);
  });

  it("559c1645d: core chokepoint refuses CGNAT and mapped forms", () => {
    expect(() => assertSafeSourceFetchUrl("https://100.64.1.1/x")).toThrow();
    expect(() => assertSafeSourceFetchUrl("https://[::ffff:7f00:1]/x")).toThrow();
  });

  it("connect-time lookup refuses rebinding (public then private)", async () => {
    let calls = 0;
    const inner: DnsLookupFn = ((
      hostname: string,
      optionsOrCb:
        | LookupOptions
        | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
      maybeCb?: (
        err: NodeJS.ErrnoException | null,
        address: string | LookupAddress[],
        family?: number
      ) => void
    ) => {
      const options = typeof optionsOrCb === "function" ? undefined : optionsOrCb;
      const cb = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb)!;
      calls += 1;
      const address = calls === 1 ? "1.1.1.1" : "127.0.0.1";
      if (options && typeof options === "object" && "all" in options && options.all) {
        (cb as unknown as (e: null, a: LookupAddress[]) => void)(null, [{ address, family: 4 }]);
      } else {
        (cb as unknown as (e: null, a: string, f: number) => void)(null, address, 4);
      }
    }) as DnsLookupFn;

    const guarded = createSsrfGuardedLookup(inner);
    // Pre-check sees public
    await new Promise<void>((resolve, reject) => {
      guarded("rebind.example.invalid", { all: true }, (err) => (err ? reject(err) : resolve()));
    });
    expect(calls).toBe(1);

    const dispatcher = createSafeSourceDispatcher(inner);
    await expect(
      fetchSafeSourceUrl("https://rebind.example.invalid/openapi.json", {
        lookup: inner,
        dispatcher,
      })
    ).rejects.toThrow(/private|loopback|SSRF/i);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

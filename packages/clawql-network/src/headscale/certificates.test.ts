import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { bootstrapHeadscale } from "./bootstrap.js";
import {
  generateHeadscaleDnsFragment,
  labDevDnsFragment,
  type InternalAcmeCertificateTier,
  type OwnDomainCertificateTier,
} from "./certificates.js";

const ownDomain = (
  overrides: Partial<OwnDomainCertificateTier> = {}
): OwnDomainCertificateTier => ({
  tier: "own-domain",
  baseDomain: "mesh.example.com",
  zone: "example.com",
  provider: {
    name: "cloudflare",
    api_token: "file:/run/credentials/cloudflare-dns",
  },
  ...overrides,
});

describe("generateHeadscaleDnsFragment", () => {
  it("generates own-domain Let's Encrypt DNS-01 YAML without secrets", async () => {
    const fragment = await Effect.runPromise(generateHeadscaleDnsFragment(ownDomain()));
    expect(fragment.certificatesEnabled).toBe(true);
    expect(fragment.requiresChallengeProvider).toBe(true);
    expect(fragment.yaml).toContain("magic_dns: true");
    expect(fragment.yaml).toContain("base_domain: mesh.example.com");
    expect(fragment.yaml).toContain("enabled: true");
    expect(fragment.yaml).toContain("zone: example.com");
    expect(fragment.yaml).toContain("name: cloudflare");
    expect(fragment.yaml).toContain('api_token: "file:/run/credentials/cloudflare-dns"');
    expect(fragment.yaml).not.toMatch(/api_token: (?!"file:|"\$\{)/);
  });

  it("refuses clawql.local for ACME certificate issuance", async () => {
    const error = await Effect.runPromise(
      generateHeadscaleDnsFragment(
        ownDomain({ baseDomain: "clawql.local", zone: "clawql.local" })
      ).pipe(Effect.flip)
    );
    expect(error.reason).toBe("private-use-domain");
    expect(error.message).toMatch(/clawql\.local/);

    const internal = await Effect.runPromise(
      generateHeadscaleDnsFragment({
        tier: "internal-acme",
        baseDomain: "nodes.clawql.local",
        acmeServer: "acme-dns",
        acmeDirectoryUrl: "https://ca.internal.example/acme/acme/directory",
        provider: { name: "acmedns", config: "file:/etc/headscale/acme-dns.json" },
      }).pipe(Effect.flip)
    );
    expect(internal.reason).toBe("private-use-domain");
  });

  it("refuses uppercase base_domain and raw provider secrets", async () => {
    const upper = await Effect.runPromise(
      generateHeadscaleDnsFragment(ownDomain({ baseDomain: "Mesh.Example.COM" })).pipe(Effect.flip)
    );
    expect(upper.reason).toBe("domain-not-lowercase");

    const secret = await Effect.runPromise(
      generateHeadscaleDnsFragment(
        ownDomain({
          provider: { name: "cloudflare", api_token: "super-secret-cloudflare-token-value" },
        })
      ).pipe(Effect.flip)
    );
    expect(secret.reason).toBe("secret-in-yaml");
  });

  it("emits an internal-acme acmedns provider fragment", async () => {
    const tier: InternalAcmeCertificateTier = {
      tier: "internal-acme",
      baseDomain: "mesh.example.com",
      zone: "example.com",
      acmeServer: "acme-dns",
      acmeDirectoryUrl: "https://ca.mesh.example.com/acme/acme/directory",
      provider: { name: "acmedns", config: "file:/etc/headscale/acme-dns-registrations.json" },
    };
    const fragment = await Effect.runPromise(generateHeadscaleDnsFragment(tier));
    expect(fragment.yaml).toContain("name: acmedns");
    expect(fragment.yaml).toContain('config: "file:/etc/headscale/acme-dns-registrations.json"');
    expect(fragment.yaml).toContain("certificates:");
    expect(fragment.yaml).toContain("enabled: true");
    expect(fragment.yaml).not.toContain("password:");
  });

  it("airgap path does not require dns.challenge.provider", async () => {
    const fragment = await Effect.runPromise(
      generateHeadscaleDnsFragment({
        tier: "airgap",
        baseDomain: "mesh.example.com",
        internalCaCertPath: "/etc/clawql/internal-ca.crt",
      })
    );
    expect(fragment.requiresChallengeProvider).toBe(false);
    expect(fragment.certificatesEnabled).toBe(false);
    expect(fragment.yaml).not.toContain("challenge:");
    expect(fragment.yaml).not.toContain("provider:");
    expect(fragment.yaml).toContain("magic_dns: true");
    expect(fragment.yaml).toContain("enabled: false");
  });

  it("lab/dev fragment keeps clawql.local as HTTP-on-mesh only", () => {
    const fragment = labDevDnsFragment();
    expect(fragment.labHttpOnly).toBe(true);
    expect(fragment.certificatesEnabled).toBe(false);
    expect(fragment.yaml).toContain("base_domain: clawql.local");
    expect(fragment.yaml).toContain("HTTP-on-mesh only");
    expect(fragment.yaml).not.toContain("challenge:");
  });
});

describe("bootstrapHeadscale default template", () => {
  it("does not pretend clawql.local can hold public certs", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-hs-boot-"));
    const previous = process.env.CLAWQL_HOME;
    process.env.CLAWQL_HOME = home;
    try {
      const result = await Effect.runPromise(bootstrapHeadscale({ controlPlaneHost: "localhost" }));
      const yaml = await readFile(result.configPath, "utf8");
      expect(result.labHttpOnly).toBe(true);
      expect(result.certificatesEnabled).toBe(false);
      expect(yaml).toContain("base_domain: clawql.local");
      expect(yaml).toContain("HTTP-on-mesh only");
      expect(yaml).toContain("enabled: false");
      expect(yaml).not.toContain("dns_config:");
    } finally {
      if (previous === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
});

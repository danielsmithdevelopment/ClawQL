import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { generateAirgapCsr, planNodeCertificate, validateCertKeyPaths } from "./node-cert.js";

describe("planNodeCertificate", () => {
  it("plans tailscale cert and destination paths for own-domain", async () => {
    const plan = await Effect.runPromise(
      planNodeCertificate({
        tier: {
          tier: "own-domain",
          baseDomain: "mesh.example.com",
          provider: { name: "cloudflare", api_token: "file:/run/credentials/cf" },
        },
        magicDnsName: "inference.mesh.example.com",
        certDir: "/var/lib/clawql/certs",
      })
    );
    expect(plan.tier).toBe("own-domain");
    expect(plan.command).toEqual([
      "tailscale",
      "cert",
      "--cert-file",
      "/var/lib/clawql/certs/inference.mesh.example.com.crt",
      "--key-file",
      "/var/lib/clawql/certs/inference.mesh.example.com.key",
      "inference.mesh.example.com",
    ]);
    expect(plan.certPath).toBe("/var/lib/clawql/certs/inference.mesh.example.com.crt");
    expect(plan.keyPath).toBe("/var/lib/clawql/certs/inference.mesh.example.com.key");
    expect(plan.diagnostics[0]?.tier).toBe("own-domain");
  });

  it("plans internal-acme with the step-ca directory override", async () => {
    const plan = await Effect.runPromise(
      planNodeCertificate({
        tier: {
          tier: "internal-acme",
          baseDomain: "mesh.example.com",
          acmeServer: "step-ca",
          acmeDirectoryUrl: "https://ca.mesh.example.com/acme/acme/directory",
          provider: { name: "acmedns", config: "file:/etc/headscale/acme-dns.json" },
        },
        magicDnsName: "gpu.mesh.example.com",
        certDir: "/tmp/certs",
      })
    );
    expect(plan.tier).toBe("internal-acme");
    if (plan.tier === "internal-acme") {
      expect(plan.env.TS_DEBUG_ACME_DIRECTORY_URL).toBe(
        "https://ca.mesh.example.com/acme/acme/directory"
      );
    }
  });

  it("plans airgap CSR against an internal CA and validates cert/key paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-node-cert-"));
    try {
      const plan = await Effect.runPromise(
        generateAirgapCsr({
          magicDnsName: "node.mesh.example.com",
          certDir: dir,
          meshAddress: "100.64.0.12",
        })
      );
      expect(plan.mode).toBe("internal-ca-csr");
      expect(plan.csrPath).toBeTruthy();
      expect(plan.command[0]).toBe("openssl");

      const missing = await Effect.runPromise(validateCertKeyPaths(plan.certPath, plan.keyPath));
      expect(missing.ok).toBe(false);
      expect(missing.diagnostic.failingChallenge).toBe("cert-key-missing");

      await writeFile(plan.certPath, "CERT\n", "utf8");
      const present = await Effect.runPromise(validateCertKeyPaths(plan.certPath, plan.keyPath));
      expect(present.ok).toBe(true);
      expect(present.diagnostic.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

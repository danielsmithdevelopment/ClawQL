/**
 * Node certificate planning for Headscale MagicDNS names.
 *
 * ACME tiers: the node runs `tailscale cert <magicdns-name>`. Headscale
 * publishes the DNS-01 challenge. Airgap: internal CA (CSR) is the real
 * form; a self-signed cert with the mesh address in the SAN is a no-domain
 * fallback only.
 */

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";

import { NetworkCertificateError, NetworkCommandError } from "../errors.js";
import { commandAvailable, spawnCollect } from "../internal/subprocess.js";
import {
  type CertificateTier,
  type CertificateTierId,
  isLocalMagicDnsName,
  isPrivateUseDnsName,
  LAB_MAGICDNS_DOMAIN,
  normalizeDnsName,
} from "./certificates.js";

export type NodeCertDiagnostic = {
  readonly tier: CertificateTierId | "lab-dev";
  readonly ok: boolean;
  readonly failingChallenge?: string;
  readonly remedy: string;
};

export type NodeCertPaths = {
  readonly certPath: string;
  readonly keyPath: string;
  readonly csrPath?: string;
};

export type TailscaleCertPlan = {
  readonly tier: CertificateTierId;
  readonly magicDnsName: string;
  readonly command: readonly string[];
  readonly certPath: string;
  readonly keyPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly notes: readonly string[];
  readonly diagnostics: readonly NodeCertDiagnostic[];
};

export type AirgapCertPlan = {
  readonly tier: "airgap";
  readonly magicDnsName: string;
  readonly mode: "internal-ca-csr" | "self-signed-fallback";
  readonly command: readonly string[];
  readonly certPath: string;
  readonly keyPath: string;
  readonly csrPath?: string;
  readonly notes: readonly string[];
  readonly diagnostics: readonly NodeCertDiagnostic[];
};

export type NodeCertPlan = TailscaleCertPlan | AirgapCertPlan;

const diagnostic = (
  tier: NodeCertDiagnostic["tier"],
  ok: boolean,
  remedy: string,
  failingChallenge?: string
): NodeCertDiagnostic => ({
  tier,
  ok,
  remedy,
  ...(failingChallenge ? { failingChallenge } : {}),
});

export const defaultNodeCertPaths = (magicDnsName: string, certDir: string): NodeCertPaths => {
  const safe = normalizeDnsName(magicDnsName).replace(/[^a-zA-Z0-9.-]/g, "_");
  return {
    certPath: join(certDir, `${safe}.crt`),
    keyPath: join(certDir, `${safe}.key`),
    csrPath: join(certDir, `${safe}.csr`),
  };
};

const requireMagicDnsName = (
  magicDnsName: string,
  baseDomain: string
): Effect.Effect<string, NetworkCertificateError> => {
  const name = normalizeDnsName(magicDnsName).toLowerCase();
  const domain = normalizeDnsName(baseDomain).toLowerCase();
  if (!name) {
    return Effect.fail(
      new NetworkCertificateError({
        reason: "empty-magicdns-name",
        message: "MagicDNS name is required",
        remedy: `Use a name under ${domain}, such as inference.${domain}.`,
      })
    );
  }
  if (name !== domain && !name.endsWith(`.${domain}`)) {
    return Effect.fail(
      new NetworkCertificateError({
        reason: "name-outside-base-domain",
        message: `${name} is not under dns.base_domain ${domain}`,
        remedy: `Request a certificate for <host>.${domain}.`,
      })
    );
  }
  return Effect.succeed(name);
};

export const planTailscaleCert = (input: {
  readonly tier: Exclude<CertificateTier, { tier: "airgap" }>;
  readonly magicDnsName: string;
  readonly certDir: string;
}): Effect.Effect<TailscaleCertPlan, NetworkCertificateError> =>
  Effect.gen(function* () {
    const baseDomain = input.tier.baseDomain;
    const magicDnsName = yield* requireMagicDnsName(input.magicDnsName, baseDomain);
    const paths = defaultNodeCertPaths(magicDnsName, input.certDir);
    const command = [
      "tailscale",
      "cert",
      "--cert-file",
      paths.certPath,
      "--key-file",
      paths.keyPath,
      magicDnsName,
    ] as const;

    const diagnostics: NodeCertDiagnostic[] = [];
    const notes: string[] = [
      `Run: ${command.join(" ")}`,
      `Certificate lands at ${paths.certPath}; private key at ${paths.keyPath}. The node generates the key; Headscale never sees it.`,
      "Headscale publishes the ACME DNS-01 challenge through dns.challenge.provider.",
    ];
    const env: Record<string, string> = {};

    if (isLocalMagicDnsName(baseDomain)) {
      diagnostics.push(
        diagnostic(
          input.tier.tier,
          false,
          "Switch dns.base_domain to a name the ACME CA will issue for, or use the airgap internal-CA tier.",
          "dns.base_domain"
        )
      );
    }

    if (input.tier.tier === "own-domain") {
      notes.push("ACME directory defaults to Let's Encrypt production.");
      if (isPrivateUseDnsName(baseDomain)) {
        diagnostics.push(
          diagnostic(
            "own-domain",
            false,
            "Point dns.base_domain at a public name Let's Encrypt can issue for.",
            "dns.base_domain"
          )
        );
      }
      diagnostics.push(
        diagnostic(
          "own-domain",
          diagnostics.every((d) => d.ok),
          "Enable dns.certificates, configure dns.challenge.provider with file: secrets, then run tailscale cert on the node."
        )
      );
    } else {
      env.TS_DEBUG_ACME_DIRECTORY_URL = input.tier.acmeDirectoryUrl;
      notes.push(
        `internal-acme uses ${input.tier.acmeServer} at ${input.tier.acmeDirectoryUrl}. Tailscale's supported ACME directory is Let's Encrypt; pointing tailscale cert at step-ca uses the TS_DEBUG_ACME_DIRECTORY_URL override.`
      );
      notes.push(
        "Install the internal ACME CA root on the node so the ACME HTTPS directory is trusted. No external CA is required."
      );
      diagnostics.push(
        diagnostic(
          "internal-acme",
          true,
          "Register each MagicDNS name with acme-dns (or publish DNS-01 another way), set TS_DEBUG_ACME_DIRECTORY_URL to the step-ca directory, then run tailscale cert."
        )
      );
    }

    return {
      tier: input.tier.tier,
      magicDnsName,
      command,
      certPath: paths.certPath,
      keyPath: paths.keyPath,
      env,
      notes,
      diagnostics,
    };
  });

export const planAirgapCertificate = (input: {
  readonly magicDnsName: string;
  readonly certDir: string;
  readonly meshAddress?: string;
  readonly internalCa?: boolean;
}): Effect.Effect<AirgapCertPlan, NetworkCertificateError> =>
  Effect.sync(() => {
    const magicDnsName =
      normalizeDnsName(input.magicDnsName).toLowerCase() || `node.${LAB_MAGICDNS_DOMAIN}`;
    const paths = defaultNodeCertPaths(magicDnsName, input.certDir);
    const useInternalCa = input.internalCa !== false;
    const sanParts = [`DNS:${magicDnsName}`];
    if (input.meshAddress?.trim()) sanParts.push(`IP:${input.meshAddress.trim()}`);
    const san = sanParts.join(",");

    if (useInternalCa) {
      const command = [
        "openssl",
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        paths.keyPath,
        "-out",
        paths.csrPath!,
        "-subj",
        `/CN=${magicDnsName}`,
        "-addext",
        `subjectAltName=${san}`,
      ] as const;
      return {
        tier: "airgap" as const,
        magicDnsName,
        mode: "internal-ca-csr" as const,
        command,
        certPath: paths.certPath,
        keyPath: paths.keyPath,
        csrPath: paths.csrPath,
        notes: [
          "Generate a CSR on the node, submit it to the internal CA, and install the signed certificate.",
          "Distribute the internal CA root by MDM so mesh clients trust node certificates.",
          `CSR command: ${command.join(" ")}`,
        ],
        diagnostics: [
          diagnostic(
            "airgap",
            true,
            "Sign the CSR with the internal CA and place the certificate at the planned cert path. dns.challenge.provider is not used."
          ),
        ],
      };
    }

    const command = [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      paths.keyPath,
      "-out",
      paths.certPath,
      "-days",
      "825",
      "-subj",
      `/CN=${magicDnsName}`,
      "-addext",
      `subjectAltName=${san}`,
    ] as const;
    return {
      tier: "airgap" as const,
      magicDnsName,
      mode: "self-signed-fallback" as const,
      command,
      certPath: paths.certPath,
      keyPath: paths.keyPath,
      notes: [
        "No-domain fallback: self-signed certificate with the MagicDNS name and mesh address in the SAN.",
        "This is not the launch airgap form. Prefer an internal CA whose root is distributed by MDM.",
        `Command: ${command.join(" ")}`,
      ],
      diagnostics: [
        diagnostic(
          "airgap",
          true,
          "Use an internal CA when a domain or MDM root is available. Self-signed SAN fallback is only for no-domain labs."
        ),
      ],
    };
  });

export const planNodeCertificate = (input: {
  readonly tier: CertificateTier;
  readonly magicDnsName: string;
  readonly certDir: string;
  readonly meshAddress?: string;
  readonly airgapSelfSignedFallback?: boolean;
}): Effect.Effect<NodeCertPlan, NetworkCertificateError> => {
  if (input.tier.tier === "airgap") {
    return planAirgapCertificate({
      magicDnsName: input.magicDnsName,
      certDir: input.certDir,
      meshAddress: input.meshAddress,
      internalCa: input.airgapSelfSignedFallback !== true,
    });
  }
  return planTailscaleCert({
    tier: input.tier,
    magicDnsName: input.magicDnsName,
    certDir: input.certDir,
  });
};

export type CertKeyValidation = {
  readonly ok: boolean;
  readonly certPath: string;
  readonly keyPath: string;
  readonly missing: readonly string[];
  readonly diagnostic: NodeCertDiagnostic;
};

const pathExists = (path: string): Effect.Effect<boolean, never> =>
  Effect.tryPromise({
    try: async () => {
      await access(path, constants.R_OK);
      return true;
    },
    catch: () => false,
  }).pipe(Effect.catch(() => Effect.succeed(false)));

export const validateCertKeyPaths = (
  certPath: string,
  keyPath: string,
  tier: CertificateTierId = "airgap"
): Effect.Effect<CertKeyValidation, never> =>
  Effect.gen(function* () {
    const certOk = yield* pathExists(certPath);
    const keyOk = yield* pathExists(keyPath);
    const missing = [...(certOk ? [] : [certPath]), ...(keyOk ? [] : [keyPath])];
    const ok = missing.length === 0;
    return {
      ok,
      certPath,
      keyPath,
      missing,
      diagnostic: diagnostic(
        tier,
        ok,
        ok
          ? "Certificate and key files are present."
          : `Missing ${missing.join(" and ")}. Issue or install the node certificate, then re-check paths.`,
        ok ? undefined : "cert-key-missing"
      ),
    };
  });

export const generateAirgapCsr = (input: {
  readonly magicDnsName: string;
  readonly certDir: string;
  readonly meshAddress?: string;
}): Effect.Effect<AirgapCertPlan, NetworkCertificateError | NetworkCommandError> =>
  Effect.gen(function* () {
    const plan = yield* planAirgapCertificate({
      magicDnsName: input.magicDnsName,
      certDir: input.certDir,
      meshAddress: input.meshAddress,
      internalCa: true,
    });
    yield* Effect.tryPromise({
      try: () => mkdir(input.certDir, { recursive: true, mode: 0o700 }),
      catch: (cause) =>
        new NetworkCertificateError({
          reason: "cert-dir",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const openssl = yield* commandAvailable("openssl");
    if (!openssl) {
      return yield* Effect.fail(
        new NetworkCertificateError({
          reason: "openssl-missing",
          message: "openssl is required to generate an airgap CSR",
          remedy: plan.notes.join(" "),
        })
      );
    }
    const [bin, ...args] = plan.command;
    yield* spawnCollect(bin!, args, { timeoutMs: 30_000 });
    return plan;
  });

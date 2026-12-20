/**
 * Headscale node-certificate tiers and YAML fragments.
 *
 * `dns.certificates` needs a domain the operator controls. Private-use names
 * such as `clawql.local` cannot receive Let's Encrypt node certificates.
 * Generated YAML never embeds credential values — only `file:` references
 * or `${ENV}` placeholders.
 */

import { Effect } from "effect";

import { NetworkCertificateError } from "../errors.js";

export const ACME_CHALLENGE_PROVIDERS = [
  "acmedns",
  "cloudflare",
  "digitalocean",
  "gigahost",
  "googleclouddns",
  "hetzner",
  "ovh",
  "porkbun",
  "powerdns",
  "rfc2136",
] as const;

export type AcmeChallengeProviderName = (typeof ACME_CHALLENGE_PROVIDERS)[number];

export const LAB_MAGICDNS_DOMAIN = "clawql.local";

export type CertificateTierId = "own-domain" | "internal-acme" | "airgap";

export type SecretRef = string;

export type AcmeChallengeProvider =
  | {
      readonly name: "acmedns";
      readonly config: SecretRef;
    }
  | {
      readonly name: "cloudflare";
      readonly api_token: SecretRef;
      readonly zone_token?: SecretRef;
    }
  | {
      readonly name: "digitalocean";
      readonly auth_token: SecretRef;
    }
  | {
      readonly name: "gigahost";
      readonly api_key: SecretRef;
    }
  | {
      readonly name: "googleclouddns";
      readonly gcp_project: string;
      readonly gcp_application_default?: string;
    }
  | {
      readonly name: "hetzner";
      readonly api_token: SecretRef;
    }
  | {
      readonly name: "ovh";
      readonly endpoint: string;
      readonly application_key: SecretRef;
      readonly application_secret: SecretRef;
      readonly consumer_key: SecretRef;
    }
  | {
      readonly name: "porkbun";
      readonly api_key: SecretRef;
      readonly api_secret_key: SecretRef;
    }
  | {
      readonly name: "powerdns";
      readonly api_token: SecretRef;
      readonly server_url: string;
      readonly server_id?: string;
    }
  | {
      readonly name: "rfc2136";
      readonly server: string;
      readonly key_name: string;
      readonly key: SecretRef;
      readonly key_alg?: string;
    };

export type OwnDomainCertificateTier = {
  readonly tier: "own-domain";
  readonly baseDomain: string;
  readonly zone?: string;
  readonly provider: AcmeChallengeProvider;
};

export type InternalAcmeCertificateTier = {
  readonly tier: "internal-acme";
  readonly baseDomain: string;
  readonly zone?: string;
  readonly acmeServer: "acme-dns" | "step-ca";
  readonly acmeDirectoryUrl: string;
  readonly provider: AcmeChallengeProvider;
};

export type AirgapCertificateTier = {
  readonly tier: "airgap";
  /** MagicDNS domain. Defaults to clawql.local (HTTP-on-mesh names). */
  readonly baseDomain?: string;
  readonly internalCaCertPath?: string;
};

export type CertificateTier =
  OwnDomainCertificateTier | InternalAcmeCertificateTier | AirgapCertificateTier;

export type HeadscaleDnsFragment = {
  readonly yaml: string;
  readonly lines: readonly string[];
  readonly baseDomain: string;
  readonly certificatesEnabled: boolean;
  readonly requiresChallengeProvider: boolean;
  readonly labHttpOnly: boolean;
};

const SPECIAL_USE_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".invalid",
  ".test",
  ".example",
  ".onion",
  ".lan",
  ".home.arpa",
] as const;

const DOMAIN_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const FILE_REF_RE = /^file:[^\s]+$/;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const PATH_RE = /^\/[^\s]+$|^[A-Za-z]:\\[^\s]+$/;

const certError = (reason: string, message: string, remedy?: string): NetworkCertificateError =>
  new NetworkCertificateError({ reason, message, remedy });

export const isAcmeChallengeProviderName = (value: string): value is AcmeChallengeProviderName =>
  (ACME_CHALLENGE_PROVIDERS as readonly string[]).includes(value);

export const normalizeDnsName = (value: string): string => value.trim().replace(/\.$/, "");

export const isPrivateUseDnsName = (domain: string): boolean => {
  const name = normalizeDnsName(domain).toLowerCase();
  if (name === "localhost" || name === "local" || name === LAB_MAGICDNS_DOMAIN) return true;
  return SPECIAL_USE_SUFFIXES.some((suffix) => name.endsWith(suffix));
};

export const isSecretReference = (value: string): boolean => {
  const trimmed = value.trim();
  return FILE_REF_RE.test(trimmed) || ENV_PLACEHOLDER_RE.test(trimmed);
};

export const isCredentialFilePath = (value: string): boolean => PATH_RE.test(value.trim());

const requireLowercaseDomain = (
  domain: string,
  field: string
): Effect.Effect<string, NetworkCertificateError> => {
  const normalized = normalizeDnsName(domain);
  if (!normalized) {
    return Effect.fail(
      certError(
        "empty-domain",
        `${field} is required`,
        "Set a lowercase DNS name the operator controls."
      )
    );
  }
  if (normalized !== normalized.toLowerCase()) {
    return Effect.fail(
      certError(
        "domain-not-lowercase",
        `${field} must be lowercase (Headscale dns.base_domain)`,
        `Use ${normalized.toLowerCase()} instead of ${normalized}.`
      )
    );
  }
  if (!DOMAIN_RE.test(normalized)) {
    return Effect.fail(
      certError(
        "invalid-domain",
        `${field} is not a valid DNS name: ${normalized}`,
        "Use a dotted lowercase name such as mesh.example.com."
      )
    );
  }
  return Effect.succeed(normalized);
};

export const isLocalMagicDnsName = (domain: string): boolean => {
  const name = normalizeDnsName(domain).toLowerCase();
  return name === "local" || name === LAB_MAGICDNS_DOMAIN || name.endsWith(".local");
};

const refuseAcmePrivateName = (
  domain: string,
  field: string
): Effect.Effect<void, NetworkCertificateError> => {
  if (isLocalMagicDnsName(domain)) {
    return Effect.fail(
      certError(
        "private-use-domain",
        `${field} ${domain} cannot hold ACME node certificates. Private-use names such as clawql.local are refused for ACME tiers.`,
        "Use an own-domain or operator-controlled name, or switch to the airgap internal-CA tier."
      )
    );
  }
  return Effect.void;
};

const requirePublicCaDomain = (
  domain: string,
  field: string
): Effect.Effect<void, NetworkCertificateError> =>
  Effect.gen(function* () {
    yield* refuseAcmePrivateName(domain, field);
    if (isPrivateUseDnsName(domain)) {
      return yield* Effect.fail(
        certError(
          "non-public-domain",
          `${field} ${domain} is not a public domain Let's Encrypt can issue for.`,
          "Point dns.base_domain at a public name you control, delegated so DNS-01 TXT records can be published."
        )
      );
    }
  });

const requireSecretRef = (
  value: string,
  field: string
): Effect.Effect<string, NetworkCertificateError> => {
  const trimmed = value.trim();
  if (!isSecretReference(trimmed)) {
    return Effect.fail(
      certError(
        "secret-in-yaml",
        `${field} must be a file: path or \${ENV} placeholder; credential values are not written to generated YAML.`,
        `Store the secret in a file and set ${field}: file:/run/credentials/${field.replace(/[^a-z0-9]+/gi, "-")}`
      )
    );
  }
  return Effect.succeed(trimmed);
};

const requirePlain = (
  value: string,
  field: string
): Effect.Effect<string, NetworkCertificateError> => {
  const trimmed = value.trim();
  if (!trimmed) {
    return Effect.fail(certError("missing-setting", `${field} is required`));
  }
  return Effect.succeed(trimmed);
};

export const validateChallengeProvider = (
  provider: AcmeChallengeProvider
): Effect.Effect<AcmeChallengeProvider, NetworkCertificateError> =>
  Effect.gen(function* () {
    if (!isAcmeChallengeProviderName(provider.name)) {
      return yield* Effect.fail(
        certError(
          "unsupported-provider",
          `dns.challenge.provider name ${String((provider as { name: string }).name)} is not supported`,
          `Use one of: ${ACME_CHALLENGE_PROVIDERS.join(", ")}.`
        )
      );
    }

    switch (provider.name) {
      case "acmedns":
        return { name: "acmedns", config: yield* requireSecretRef(provider.config, "config") };
      case "cloudflare":
        return {
          name: "cloudflare",
          api_token: yield* requireSecretRef(provider.api_token, "api_token"),
          ...(provider.zone_token
            ? { zone_token: yield* requireSecretRef(provider.zone_token, "zone_token") }
            : {}),
        };
      case "digitalocean":
        return {
          name: "digitalocean",
          auth_token: yield* requireSecretRef(provider.auth_token, "auth_token"),
        };
      case "gigahost":
        return { name: "gigahost", api_key: yield* requireSecretRef(provider.api_key, "api_key") };
      case "googleclouddns": {
        const gcp_project = yield* requirePlain(provider.gcp_project, "gcp_project");
        const cred = provider.gcp_application_default?.trim();
        if (cred && !isCredentialFilePath(cred)) {
          return yield* Effect.fail(
            certError(
              "invalid-credential-path",
              "googleclouddns gcp_application_default must be a filesystem path, not file: contents.",
              "Set gcp_application_default to the credential file path. Headscale treats file: as file contents; this provider expects a filename."
            )
          );
        }
        return {
          name: "googleclouddns",
          gcp_project,
          ...(cred ? { gcp_application_default: cred } : {}),
        };
      }
      case "hetzner":
        return {
          name: "hetzner",
          api_token: yield* requireSecretRef(provider.api_token, "api_token"),
        };
      case "ovh":
        return {
          name: "ovh",
          endpoint: yield* requirePlain(provider.endpoint, "endpoint"),
          application_key: yield* requireSecretRef(provider.application_key, "application_key"),
          application_secret: yield* requireSecretRef(
            provider.application_secret,
            "application_secret"
          ),
          consumer_key: yield* requireSecretRef(provider.consumer_key, "consumer_key"),
        };
      case "porkbun":
        return {
          name: "porkbun",
          api_key: yield* requireSecretRef(provider.api_key, "api_key"),
          api_secret_key: yield* requireSecretRef(provider.api_secret_key, "api_secret_key"),
        };
      case "powerdns":
        return {
          name: "powerdns",
          api_token: yield* requireSecretRef(provider.api_token, "api_token"),
          server_url: yield* requirePlain(provider.server_url, "server_url"),
          ...(provider.server_id
            ? { server_id: yield* requirePlain(provider.server_id, "server_id") }
            : {}),
        };
      case "rfc2136":
        return {
          name: "rfc2136",
          server: yield* requirePlain(provider.server, "server"),
          key_name: yield* requirePlain(provider.key_name, "key_name"),
          key: yield* requireSecretRef(provider.key, "key"),
          ...(provider.key_alg
            ? { key_alg: yield* requirePlain(provider.key_alg, "key_alg") }
            : {}),
        };
    }
  });

const resolveZone = (
  baseDomain: string,
  zone: string | undefined
): Effect.Effect<string, NetworkCertificateError> =>
  Effect.gen(function* () {
    const resolved = zone?.trim()
      ? yield* requireLowercaseDomain(zone, "dns.certificates.zone")
      : baseDomain;
    if (resolved !== baseDomain && !baseDomain.endsWith(`.${resolved}`)) {
      return yield* Effect.fail(
        certError(
          "zone-mismatch",
          `dns.certificates.zone ${resolved} must equal or contain dns.base_domain ${baseDomain}`,
          `Set zone to ${baseDomain} or a parent zone such as example.com.`
        )
      );
    }
    return resolved;
  });

const yamlScalar = (value: string): string => {
  if (value === "" || /[:#{}[\],&*?|<>=!%@`]/.test(value) || value !== value.trim()) {
    return JSON.stringify(value);
  }
  return value;
};

const providerYamlLines = (provider: AcmeChallengeProvider): string[] => {
  const lines = ["    provider:", `      name: ${provider.name}`];
  const entries = Object.entries(provider).filter(([key]) => key !== "name");
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    lines.push(`      ${key}: ${yamlScalar(String(value))}`);
  }
  return lines;
};

const fragmentFromLines = (
  lines: readonly string[],
  meta: Omit<HeadscaleDnsFragment, "yaml" | "lines">
): HeadscaleDnsFragment => ({
  yaml: `${lines.join("\n")}\n`,
  lines,
  ...meta,
});

export const labDevDnsFragment = (): HeadscaleDnsFragment => {
  const lines = [
    "# Lab/dev MagicDNS. clawql.local is HTTP-on-mesh only.",
    "# Let's Encrypt cannot issue node certificates for this private-use name.",
    "dns:",
    "  magic_dns: true",
    `  base_domain: ${LAB_MAGICDNS_DOMAIN}`,
    "  certificates:",
    "    enabled: false",
  ];
  return fragmentFromLines(lines, {
    baseDomain: LAB_MAGICDNS_DOMAIN,
    certificatesEnabled: false,
    requiresChallengeProvider: false,
    labHttpOnly: true,
  });
};

const acmeDnsLines = (input: {
  readonly baseDomain: string;
  readonly zone: string;
  readonly provider: AcmeChallengeProvider;
  readonly comment: string;
}): string[] => [
  input.comment,
  "dns:",
  "  magic_dns: true",
  `  base_domain: ${input.baseDomain}`,
  "  certificates:",
  "    enabled: true",
  `    zone: ${input.zone}`,
  "  challenge:",
  ...providerYamlLines(input.provider),
];

export const generateHeadscaleDnsFragment = (
  tier: CertificateTier
): Effect.Effect<HeadscaleDnsFragment, NetworkCertificateError> =>
  Effect.gen(function* () {
    if (tier.tier === "own-domain") {
      const baseDomain = yield* requireLowercaseDomain(tier.baseDomain, "dns.base_domain");
      yield* requirePublicCaDomain(baseDomain, "dns.base_domain");
      const zone = yield* resolveZone(baseDomain, tier.zone);
      const provider = yield* validateChallengeProvider(tier.provider);
      return fragmentFromLines(
        acmeDnsLines({
          baseDomain,
          zone,
          provider,
          comment:
            "# own-domain: Let's Encrypt via DNS-01. Headscale publishes the challenge; the node runs tailscale cert.",
        }),
        {
          baseDomain,
          certificatesEnabled: true,
          requiresChallengeProvider: true,
          labHttpOnly: false,
        }
      );
    }

    if (tier.tier === "internal-acme") {
      const baseDomain = yield* requireLowercaseDomain(tier.baseDomain, "dns.base_domain");
      yield* refuseAcmePrivateName(baseDomain, "dns.base_domain");
      const zone = yield* resolveZone(baseDomain, tier.zone);
      const provider = yield* validateChallengeProvider(tier.provider);
      const directory = tier.acmeDirectoryUrl.trim();
      if (!directory.startsWith("https://") && !directory.startsWith("http://")) {
        return yield* Effect.fail(
          certError(
            "invalid-acme-directory",
            "internal-acme requires an ACME directory URL for step-ca or the operator ACME server.",
            "Set acmeDirectoryUrl to https://ca.example/acme/acme/directory (step-ca) and keep acme-dns registrations in a file: config."
          )
        );
      }
      return fragmentFromLines(
        acmeDnsLines({
          baseDomain,
          zone,
          provider,
          comment: `# internal-acme: ${tier.acmeServer} issues certificates; no external CA. Directory ${directory} is a node concern (see node-cert helper). Headscale still publishes DNS-01.`,
        }),
        {
          baseDomain,
          certificatesEnabled: true,
          requiresChallengeProvider: true,
          labHttpOnly: false,
        }
      );
    }

    const baseDomain = tier.baseDomain?.trim()
      ? yield* requireLowercaseDomain(tier.baseDomain, "dns.base_domain")
      : LAB_MAGICDNS_DOMAIN;
    const caLine = tier.internalCaCertPath?.trim()
      ? `# Distribute the internal CA root by MDM: ${tier.internalCaCertPath.trim()}`
      : "# Airgap: distribute the internal CA root by MDM. dns.challenge.provider is unused.";
    const lines = [
      caLine,
      "dns:",
      "  magic_dns: true",
      `  base_domain: ${baseDomain}`,
      "  certificates:",
      "    enabled: false",
    ];
    return fragmentFromLines(lines, {
      baseDomain,
      certificatesEnabled: false,
      requiresChallengeProvider: false,
      labHttpOnly: baseDomain === LAB_MAGICDNS_DOMAIN || isPrivateUseDnsName(baseDomain),
    });
  });

export const renderHeadscaleDnsFragment = (
  tier: CertificateTier
): Effect.Effect<string, NetworkCertificateError> =>
  generateHeadscaleDnsFragment(tier).pipe(Effect.map((fragment) => fragment.yaml));

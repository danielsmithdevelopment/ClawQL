import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

import { Effect } from "effect";

import { NetworkCertificateError, NetworkCommandError } from "../errors.js";
import { commandAvailable, spawnCollect } from "../internal/subprocess.js";
import { headscaleConfigPath, headscaleDir } from "../internal/paths.js";
import {
  type CertificateTier,
  generateHeadscaleDnsFragment,
  labDevDnsFragment,
} from "./certificates.js";

export type HeadscaleBootstrapConfig = {
  readonly controlPlaneHost: string;
  readonly derpMapPath?: string;
  readonly namespace?: string;
  readonly loginServerUrl?: string;
  /** Certificate tier for generated Headscale DNS. Default is lab/dev HTTP-on-mesh. */
  readonly certificateTier?: CertificateTier;
};

export type HeadscaleBootstrapResult = {
  readonly controlPlaneHost: string;
  readonly configPath: string;
  readonly namespace: string;
  readonly loginServerUrl: string;
  readonly bootstrapped: boolean;
  readonly dnsBaseDomain: string;
  readonly certificatesEnabled: boolean;
  readonly labHttpOnly: boolean;
};

const isLocalControlPlane = (host: string): boolean => {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.startsWith("localhost:")
  );
};

const defaultLoginServerUrl = (host: string): string => {
  if (host.startsWith("http://") || host.startsWith("https://")) return host;
  return `https://${host}`;
};

const toBootstrapError = (error: NetworkCertificateError): NetworkCommandError =>
  new NetworkCommandError({
    command: "headscale-dns-fragment",
    exitCode: null,
    stderr: error.reason,
    message: error.message,
  });

const writeHeadscaleConfigTemplate = (
  config: HeadscaleBootstrapConfig,
  loginServerUrl: string
): Effect.Effect<
  {
    readonly path: string;
    readonly dnsBaseDomain: string;
    readonly certificatesEnabled: boolean;
    readonly labHttpOnly: boolean;
  },
  NetworkCommandError
> =>
  Effect.gen(function* () {
    const fragment = config.certificateTier
      ? yield* generateHeadscaleDnsFragment(config.certificateTier).pipe(
          Effect.mapError(toBootstrapError)
        )
      : labDevDnsFragment();

    const path = yield* Effect.tryPromise({
      try: async () => {
        const dir = headscaleDir();
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const configPath = headscaleConfigPath();
        if (!existsSync(configPath)) {
          const lines = [
            "# ClawQL-managed Headscale config template (operator may customize)",
            `# MagicDNS ${fragment.baseDomain}: ${
              fragment.labHttpOnly
                ? "lab/dev HTTP-on-mesh only; public node certificates are not issued for this name"
                : "certificate tier configured below"
            }`,
            `server_url: ${loginServerUrl}`,
            "listen_addr: 0.0.0.0:8080",
            "metrics_listen_addr: 127.0.0.1:9090",
            "grpc_listen_addr: 0.0.0.0:50443",
            "noise:",
            "  private_key_path: noise_private.key",
            "prefixes:",
            "  v4: 100.64.0.0/10",
            "  v6: fd7a:115c:a1e0::/48",
            ...fragment.lines,
            ...(config.derpMapPath
              ? ["derp:", "  urls:", `    - file://${config.derpMapPath}`]
              : []),
            "",
          ];
          await writeFile(configPath, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
        }
        return configPath;
      },
      catch: () =>
        new NetworkCommandError({
          command: "write-headscale-config",
          exitCode: null,
          stderr: "",
          message: "failed to write Headscale config template",
        }),
    }).pipe(Effect.catch(() => Effect.succeed(headscaleConfigPath())));

    return {
      path,
      dnsBaseDomain: fragment.baseDomain,
      certificatesEnabled: fragment.certificatesEnabled,
      labHttpOnly: fragment.labHttpOnly,
    };
  });

/** Stand up or record Headscale control-plane settings (spec §4). */
export const bootstrapHeadscale = (
  config: HeadscaleBootstrapConfig
): Effect.Effect<HeadscaleBootstrapResult, NetworkCommandError> =>
  Effect.gen(function* () {
    const namespace = config.namespace ?? "clawql";
    const loginServerUrl = config.loginServerUrl ?? defaultLoginServerUrl(config.controlPlaneHost);
    const written = yield* writeHeadscaleConfigTemplate(config, loginServerUrl);

    let bootstrapped = false;
    const headscaleCli = yield* commandAvailable("headscale");
    if (headscaleCli && isLocalControlPlane(config.controlPlaneHost)) {
      yield* spawnCollect("headscale", ["namespaces", "create", namespace], {
        timeoutMs: 30_000,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
      bootstrapped = true;
    }

    return {
      controlPlaneHost: config.controlPlaneHost,
      configPath: written.path,
      namespace,
      loginServerUrl,
      bootstrapped,
      dnsBaseDomain: written.dnsBaseDomain,
      certificatesEnabled: written.certificatesEnabled,
      labHttpOnly: written.labHttpOnly,
    };
  });

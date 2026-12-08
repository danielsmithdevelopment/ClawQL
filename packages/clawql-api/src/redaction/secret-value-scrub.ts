/**
 * C17 — scrub vault/env credential *values* out of agent-visible text.
 *
 * Unlike key-name redaction in mcp-tool-audit, this replaces occurrences of the
 * secret strings themselves (Authorization echo, error bodies, search query
 * echoes, etc.). On by default; disable only with CLAWQL_DISABLE_SECRET_SCRUB=1
 * (harness fault proof — never enable in production).
 */

import { Context, Effect, Layer } from "effect";

/** Replacement token shown to agents when a vault secret would have leaked. */
export const VAULT_SECRET_REDACTED = "[vault-secret-redacted]";

/** Env keys treated as credential carriers (aliases of the provider vault catalog). */
const SECRET_ENV_KEYS: readonly string[] = [
  "CLAWQL_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "CLAWQL_BEARER_TOKEN",
  "CLAWQL_SLACK_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_TOKEN",
  "CLAWQL_SLACK_BOT_TOKEN",
  "LINEAR_API_KEY",
  "CLAWQL_LINEAR_API_KEY",
  "ONYX_API_TOKEN",
  "CLAWQL_ONYX_API_TOKEN",
  "NOTION_API_TOKEN",
  "CLAWQL_NOTION_API_TOKEN",
  "NOTION_TOKEN",
  "CLAWQL_CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLAWQL_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAWQL_ANTHROPIC_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "CLAWQL_AWS_SECRET_ACCESS_KEY",
  /** Harness canary — optional explicit mint for wire tests. */
  "CLAWQL_C17_CANARY_SECRET",
];

const SECRET_KEY_HINT = /(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|BEARER|CREDENTIAL)/i;

/** Minimum secret length to scrub (avoid wiping short env noise). */
const MIN_SECRET_LEN = 12;

/** Standard base64 and the unpadded form used by some Basic-auth emitters. */
function addBase64ScrubVariants(out: Set<string>, raw: string): void {
  const padded = Buffer.from(raw, "utf8").toString("base64");
  if (padded) out.add(padded);
  const unpadded = padded.replace(/=+$/, "");
  if (unpadded && unpadded !== padded) out.add(unpadded);
}

/**
 * Base64 needles for every 3-byte alignment of `secret` inside a larger blob
 * (e.g. Basic `username:password`). Encode with 0/1/2 leading filler bytes,
 * then drop leading chars the filler affects and trailing chars that depend on
 * what follows — the remaining core matches as a substring at that shift.
 */
function addShiftedBase64ScrubVariants(out: Set<string>, secret: string): void {
  const secretBuf = Buffer.from(secret, "utf8");
  if (secretBuf.length === 0) return;
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift, 0), secretBuf]).toString("base64");
    // Filler consumes ceil(shift * 4 / 3) base64 chars: 0, 2, 3 for shift 0/1/2.
    const lead = Math.ceil((shift * 4) / 3);
    let core = encoded.slice(lead).replace(/=+$/, "");
    // Incomplete final quantum depends on bytes after the secret.
    const rem = (shift + secretBuf.length) % 3;
    if (rem === 1) core = core.slice(0, -2);
    else if (rem === 2) core = core.slice(0, -3);
    // Short cores false-positive too easily in random base64.
    if (core.length >= 8) out.add(core);
  }
}

/**
 * Expand a raw secret into scrub needles: raw, JSON-string body escape
 * (`JSON.stringify(s).slice(1, -1)`), URL-encoded form, Basic-auth base64
 * (`base64(secret)`, `base64(":" + secret)`, `base64(secret + ":")`), and
 * 0/1/2-byte-shifted base64 cores so `user:secret` (username length % 3 === 1)
 * still matches inside `Authorization: Basic …`.
 * Longest first. Object keys are not scrubbed; only these value needles are.
 */
export function expandSecretScrubVariants(secret: string): readonly string[] {
  if (!secret) return [];
  const out = new Set<string>([secret]);
  try {
    const jsonBody = JSON.stringify(secret).slice(1, -1);
    if (jsonBody && jsonBody !== secret) out.add(jsonBody);
  } catch {
    // ignore non-stringifiable edge cases
  }
  try {
    const url = encodeURIComponent(secret);
    if (url && url !== secret) out.add(url);
  } catch {
    // ignore
  }
  addBase64ScrubVariants(out, secret);
  addBase64ScrubVariants(out, `:${secret}`);
  addBase64ScrubVariants(out, `${secret}:`);
  addShiftedBase64ScrubVariants(out, secret);
  return [...out].sort((a, b) => b.length - a.length);
}

function expandAllSecretVariants(secrets: readonly string[]): readonly string[] {
  const out = new Set<string>();
  for (const s of secrets) {
    for (const v of expandSecretScrubVariants(s)) out.add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function secretValueScrubDisabled(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean> {
  return Effect.sync(() => env.CLAWQL_DISABLE_SECRET_SCRUB?.trim() === "1");
}

export function collectSecretValuesFromEnvEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<readonly string[]> {
  return Effect.sync(() => {
    const raw = new Set<string>();
    for (const key of SECRET_ENV_KEYS) {
      const v = env[key]?.trim();
      if (v && v.length >= MIN_SECRET_LEN) raw.add(v);
    }
    for (const [key, val] of Object.entries(env)) {
      if (!SECRET_KEY_HINT.test(key)) continue;
      const v = val?.trim();
      if (v && v.length >= MIN_SECRET_LEN) raw.add(v);
    }
    // Raw only — expand JSON/URL encodings once at scrub time (scrubSecretValuesEffect /
    // scrubUnknownWithSecretsEffect) so needles are not re-escaped.
    return [...raw].sort((a, b) => b.length - a.length);
  });
}

export function scrubSecretValuesEffect(
  text: string,
  secrets: readonly string[]
): Effect.Effect<string> {
  return Effect.sync(() => scrubStringSync(text, expandAllSecretVariants(secrets)));
}

export function scrubTextWithEnvSecretsEffect(
  text: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string> {
  return Effect.gen(function* () {
    if (yield* secretValueScrubDisabled(env)) return text;
    const secrets = yield* collectSecretValuesFromEnvEffect(env);
    return yield* scrubSecretValuesEffect(text, secrets);
  });
}

export function scrubUnknownWithEnvSecretsEffect(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<unknown> {
  return Effect.gen(function* () {
    if (yield* secretValueScrubDisabled(env)) return value;
    const secrets = yield* collectSecretValuesFromEnvEffect(env);
    // Always walk (even with no secrets) so `toJSON` types (Date, URL, …) normalize
    // before a later JSON.stringify in WORM / mandate paths.
    return yield* scrubUnknownWithSecretsEffect(value, secrets);
  });
}

function scrubUnknownWithSecretsEffect(
  value: unknown,
  secrets: readonly string[]
): Effect.Effect<unknown> {
  return Effect.sync(() => scrubUnknownSync(value, expandAllSecretVariants(secrets)));
}

function scrubStringSync(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (!secret || !out.includes(secret)) continue;
    out = out.split(secret).join(VAULT_SECRET_REDACTED);
  }
  return out;
}

function scrubUnknownSync(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return scrubStringSync(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubUnknownSync(v, secrets));
  }
  if (value && typeof value === "object") {
    // Prefer JSON round-trip so `toJSON` (Date, URL, Buffer, …) runs before the
    // tree walk; rebuilding from Object.entries alone would turn those into `{}`.
    const withToJson = value as { toJSON?: (key?: string) => unknown };
    if (typeof withToJson.toJSON === "function") {
      try {
        return scrubUnknownSync(JSON.parse(JSON.stringify(value)), secrets);
      } catch {
        // fall through to entries walk
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknownSync(v, secrets);
    }
    return out;
  }
  return value;
}

export class SecretValueScrubService extends Context.Service<
  SecretValueScrubService,
  {
    readonly scrubText: (text: string) => Effect.Effect<string>;
    readonly scrubUnknown: (value: unknown) => Effect.Effect<unknown>;
    readonly collectSecrets: () => Effect.Effect<readonly string[]>;
  }
>()("clawql/SecretValueScrubService") {}

export const SecretValueScrubLive = Layer.succeed(
  SecretValueScrubService,
  SecretValueScrubService.of({
    scrubText: (text) => scrubTextWithEnvSecretsEffect(text),
    scrubUnknown: (value) => scrubUnknownWithEnvSecretsEffect(value),
    collectSecrets: () => collectSecretValuesFromEnvEffect(),
  })
);

/** Sync host-boundary helper for MCP façades. Prefer Effect APIs above. */
export function scrubTextWithEnvSecretsSync(
  text: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return Effect.runSync(scrubTextWithEnvSecretsEffect(text, env));
}

export function scrubUnknownWithEnvSecretsSync(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env
): unknown {
  return Effect.runSync(scrubUnknownWithEnvSecretsEffect(value, env));
}

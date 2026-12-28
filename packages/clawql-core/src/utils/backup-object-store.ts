/**
 * Zero-dependency S3 / R2 backup object store client (AWS SigV4) and
 * deletion-protection verifier (S3 Object Lock + Cloudflare R2 bucket lock rules).
 *
 * Used by:
 *   - `backup-erasure-tombstones.ts` (immediate encrypted tombstone upload + restore merge)
 *   - `scripts/ops/backup-object-store.mjs` (daily backup upload + download + SHA-256 verify)
 *   - `scripts/ops/verify-backup-bucket-lock.mjs` (startup & backup-job immutability guard)
 */

import { createHash, createHmac } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";

export class BackupObjectStoreError extends Data.TaggedError("BackupObjectStoreError")<{
  readonly reason: string;
  readonly status?: number;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

export type BackupBucketConfig = {
  readonly bucket: string;
  readonly region: string;
  readonly endpoint?: string;
  readonly prefix: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly forcePathStyle: boolean;
};

export type BucketLockProvider = "s3" | "r2" | "auto";

export type BucketLockVerificationResult = {
  readonly ok: true;
  readonly provider: "s3" | "r2";
  readonly bucket: string;
  readonly mode: string;
  readonly retentionDays: number | null;
  readonly indefinite?: boolean;
  readonly matchedRuleId?: string;
  readonly detail: string;
};

function wrapError(reason: string, cause?: unknown, status?: number): BackupObjectStoreError {
  return new BackupObjectStoreError({ reason, cause, status });
}

export function isBackupBucketConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAWQL_BACKUP_BUCKET?.trim());
}

export function isSyncBucketConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAWQL_SYNC_BUCKET?.trim());
}

export function resolveSyncBucketConfig(
  env: NodeJS.ProcessEnv = process.env
): BackupBucketConfig | null {
  const bucket = env.CLAWQL_SYNC_BUCKET?.trim();
  if (!bucket) return null;
  const endpoint = env.CLAWQL_SYNC_ENDPOINT?.trim() || env.R2_ENDPOINT?.trim() || undefined;
  const region =
    env.CLAWQL_SYNC_REGION?.trim() ||
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    (endpoint ? "auto" : "us-east-1");
  const prefix = (env.CLAWQL_SYNC_PREFIX?.trim() || "").replace(/^\/+/, "").replace(/\/+$/, "");
  const accessKeyId =
    env.CLAWQL_SYNC_ACCESS_KEY_ID?.trim() ||
    env.R2_ACCESS_KEY_ID?.trim() ||
    env.AWS_ACCESS_KEY_ID?.trim() ||
    "";
  const secretAccessKey =
    env.CLAWQL_SYNC_SECRET_ACCESS_KEY?.trim() ||
    env.R2_SECRET_ACCESS_KEY?.trim() ||
    env.AWS_SECRET_ACCESS_KEY?.trim() ||
    "";
  const sessionToken =
    env.CLAWQL_SYNC_SESSION_TOKEN?.trim() || env.AWS_SESSION_TOKEN?.trim() || undefined;
  const forcePathRaw = env.CLAWQL_SYNC_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    forcePathRaw === "1" || forcePathRaw === "true"
      ? true
      : forcePathRaw === "0" || forcePathRaw === "false"
        ? false
        : Boolean(endpoint);

  if (!accessKeyId || !secretAccessKey) {
    throw wrapError(
      "CLAWQL_SYNC_BUCKET is set but credentials are missing (set CLAWQL_SYNC_ACCESS_KEY_ID/CLAWQL_SYNC_SECRET_ACCESS_KEY, R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY, or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)"
    );
  }

  return {
    bucket,
    region,
    endpoint,
    prefix,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    forcePathStyle,
  };
}

export function resolveBackupBucketConfig(
  env: NodeJS.ProcessEnv = process.env
): BackupBucketConfig | null {
  const bucket = env.CLAWQL_BACKUP_BUCKET?.trim();
  if (!bucket) return null;
  const endpoint = env.CLAWQL_BACKUP_ENDPOINT?.trim() || undefined;
  const region =
    env.CLAWQL_BACKUP_REGION?.trim() ||
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    "us-east-1";
  const prefix = (env.CLAWQL_BACKUP_PREFIX?.trim() || "clawql-backups")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const accessKeyId =
    env.CLAWQL_BACKUP_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey =
    env.CLAWQL_BACKUP_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim() || "";
  const sessionToken =
    env.CLAWQL_BACKUP_SESSION_TOKEN?.trim() || env.AWS_SESSION_TOKEN?.trim() || undefined;
  const forcePathRaw = env.CLAWQL_BACKUP_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    forcePathRaw === "1" || forcePathRaw === "true"
      ? true
      : forcePathRaw === "0" || forcePathRaw === "false"
        ? false
        : Boolean(endpoint);

  if (!accessKeyId || !secretAccessKey) {
    throw wrapError(
      "CLAWQL_BACKUP_BUCKET is set but credentials are missing (set CLAWQL_BACKUP_ACCESS_KEY_ID/CLAWQL_BACKUP_SECRET_ACCESS_KEY or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)"
    );
  }

  return {
    bucket,
    region,
    endpoint,
    prefix,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    forcePathStyle,
  };
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function md5Base64(data: Buffer): string {
  return createHash("md5").update(data).digest("base64");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeObjectPath(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function formatAmzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function buildS3Url(
  config: BackupBucketConfig,
  objectKey?: string,
  query?: Record<string, string>
): { url: URL; canonicalUri: string; canonicalQueryString: string } {
  let baseUrl: URL;
  let canonicalUri: string;

  if (config.endpoint) {
    const ep = new URL(config.endpoint);
    const basePath = ep.pathname.replace(/\/+$/, "");
    if (config.forcePathStyle) {
      canonicalUri = objectKey
        ? `${basePath}/${encodeRfc3986(config.bucket)}/${encodeObjectPath(objectKey)}`
        : `${basePath}/${encodeRfc3986(config.bucket)}`;
      baseUrl = new URL(`${ep.origin}${canonicalUri}`);
    } else {
      const host = `${config.bucket}.${ep.host}`;
      canonicalUri = objectKey ? `${basePath}/${encodeObjectPath(objectKey)}` : `${basePath}/`;
      baseUrl = new URL(`${ep.protocol}//${host}${canonicalUri}`);
    }
  } else {
    const host = `${config.bucket}.s3.${config.region}.amazonaws.com`;
    canonicalUri = objectKey ? `/${encodeObjectPath(objectKey)}` : "/";
    baseUrl = new URL(`https://${host}${canonicalUri}`);
  }

  const pairs: Array<[string, string]> = [];
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
    }
    pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  }
  const canonicalQueryString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  if (canonicalQueryString) {
    baseUrl.search = canonicalQueryString;
  }

  return { url: baseUrl, canonicalUri, canonicalQueryString };
}

async function signedS3Fetch(input: {
  readonly config: BackupBucketConfig;
  readonly method: "GET" | "PUT" | "HEAD" | "DELETE";
  readonly objectKey?: string;
  readonly query?: Record<string, string>;
  readonly body?: Buffer;
  readonly contentType?: string;
  readonly extraHeaders?: Record<string, string>;
}): Promise<Response> {
  const { url, canonicalUri, canonicalQueryString } = buildS3Url(
    input.config,
    input.objectKey,
    input.query
  );
  const body = input.body ?? Buffer.alloc(0);
  const payloadHash = sha256Hex(body);
  const { amzDate, dateStamp } = formatAmzDates(new Date());

  const headersMap: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.contentType) {
    headersMap["content-type"] = input.contentType;
  }
  if (input.method === "PUT") {
    // S3 Object Lock requires Content-MD5 on PutObject.
    headersMap["content-md5"] = md5Base64(body);
  }
  if (input.config.sessionToken) {
    headersMap["x-amz-security-token"] = input.config.sessionToken;
  }
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      headersMap[k.toLowerCase()] = v.trim();
    }
  }

  const sortedKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersMap[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${input.config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.config.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authHeader =
    `AWS4-HMAC-SHA256 Credential=${input.config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders: Record<string, string> = {};
  for (const k of sortedKeys) {
    if (k === "host") continue;
    fetchHeaders[k] = headersMap[k]!;
  }
  fetchHeaders.authorization = authHeader;

  return fetch(url, {
    method: input.method,
    headers: fetchHeaders,
    body: input.method === "PUT" ? new Uint8Array(body) : undefined,
  });
}

export function qualifyBackupKey(config: BackupBucketConfig, relKey: string): string {
  const cleanRel = relKey.replace(/^\/+/, "");
  if (!config.prefix) return cleanRel;
  if (cleanRel === config.prefix || cleanRel.startsWith(`${config.prefix}/`)) return cleanRel;
  return `${config.prefix}/${cleanRel}`;
}

export function putBackupObjectEffect(input: {
  readonly key: string;
  readonly body: Buffer | string;
  readonly contentType?: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly key: string; readonly sha256: string; readonly bytes: number },
  BackupObjectStoreError
> {
  return Effect.tryPromise({
    try: async () => {
      const config = input.config ?? resolveBackupBucketConfig(input.env ?? process.env);
      if (!config) {
        throw wrapError("CLAWQL_BACKUP_BUCKET is not configured");
      }
      const buf = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body, "utf8");
      const fullKey = qualifyBackupKey(config, input.key);
      const res = await signedS3Fetch({
        config,
        method: "PUT",
        objectKey: fullKey,
        body: buf,
        contentType: input.contentType ?? "application/octet-stream",
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw wrapError(
          `backup object PUT failed for s3://${config.bucket}/${fullKey} (HTTP ${res.status}): ${detail.slice(0, 300)}`,
          undefined,
          res.status
        );
      }
      return { key: fullKey, sha256: sha256Hex(buf), bytes: buf.length };
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError(`backup object PUT failed for ${input.key}`, cause),
  });
}

export function getBackupObjectEffect(input: {
  readonly key: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly key: string; readonly body: Buffer; readonly sha256: string },
  BackupObjectStoreError
> {
  return Effect.tryPromise({
    try: async () => {
      const config = input.config ?? resolveBackupBucketConfig(input.env ?? process.env);
      if (!config) {
        throw wrapError("CLAWQL_BACKUP_BUCKET is not configured");
      }
      const fullKey = qualifyBackupKey(config, input.key);
      const res = await signedS3Fetch({
        config,
        method: "GET",
        objectKey: fullKey,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw wrapError(
          `backup object GET failed for s3://${config.bucket}/${fullKey} (HTTP ${res.status}): ${detail.slice(0, 300)}`,
          undefined,
          res.status
        );
      }
      const body = Buffer.from(await res.arrayBuffer());
      return { key: fullKey, body, sha256: sha256Hex(body) };
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError(`backup object GET failed for ${input.key}`, cause),
  });
}

const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function unescapeXmlEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (match, name: string) => {
    return XML_ENTITY_MAP[name] ?? match;
  });
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "i"));
  return match?.[1] !== undefined ? unescapeXmlEntities(match[1].trim()) : null;
}

function extractAllXmlTags(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "gi");
  for (const match of xml.matchAll(re)) {
    if (match[1] !== undefined) out.push(unescapeXmlEntities(match[1].trim()));
  }
  return out;
}

export function listBackupObjectsEffect(input: {
  readonly prefix: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly string[], BackupObjectStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const config = input.config ?? resolveBackupBucketConfig(input.env ?? process.env);
      if (!config) {
        throw wrapError("CLAWQL_BACKUP_BUCKET is not configured");
      }
      const fullPrefix = qualifyBackupKey(config, input.prefix);
      const keys: string[] = [];
      let continuationToken: string | null = null;
      for (let page = 0; page < 100; page++) {
        const query: Record<string, string> = {
          "list-type": "2",
          prefix: fullPrefix,
        };
        if (continuationToken) {
          query["continuation-token"] = continuationToken;
        }
        const res = await signedS3Fetch({
          config,
          method: "GET",
          query,
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw wrapError(
            `backup object LIST failed for s3://${config.bucket}/${fullPrefix} (HTTP ${res.status}): ${detail.slice(0, 300)}`,
            undefined,
            res.status
          );
        }
        const xml = await res.text();
        for (const key of extractAllXmlTags(xml, "Key")) {
          if (key) keys.push(key);
        }
        const truncated = extractXmlTag(xml, "IsTruncated");
        const nextToken = extractXmlTag(xml, "NextContinuationToken");
        if (truncated?.toLowerCase() === "true" && nextToken) {
          continuationToken = nextToken;
        } else {
          break;
        }
      }
      return keys;
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError(`backup object LIST failed for ${input.prefix}`, cause),
  });
}

export function deleteBackupObjectEffect(input: {
  readonly key: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly key: string; readonly deleted: boolean }, BackupObjectStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const config = input.config ?? resolveBackupBucketConfig(input.env ?? process.env);
      if (!config) {
        throw wrapError("CLAWQL_BACKUP_BUCKET is not configured");
      }
      const fullKey = qualifyBackupKey(config, input.key);
      const res = await signedS3Fetch({
        config,
        method: "DELETE",
        objectKey: fullKey,
      });
      if (res.status === 404) {
        return { key: fullKey, deleted: false };
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw wrapError(
          `backup object DELETE failed for s3://${config.bucket}/${fullKey} (HTTP ${res.status}): ${detail.slice(0, 300)}`,
          undefined,
          res.status
        );
      }
      return { key: fullKey, deleted: true };
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError(`backup object DELETE failed for ${input.key}`, cause),
  });
}

export type SyncBucketOrgDeleteResult = {
  readonly configured: boolean;
  readonly deletedKeys: readonly string[];
};

/**
 * Wipe an erased organization's object-storage prefix in the optional team
 * vault sync bucket (`CLAWQL_SYNC_BUCKET`). No-op when `CLAWQL_SYNC_BUCKET` is unset.
 */
export function deleteSyncBucketOrgPrefixEffect(input: {
  readonly orgId: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SyncBucketOrgDeleteResult, BackupObjectStoreError> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!input.config && !isSyncBucketConfigured(env)) {
      return { configured: false, deletedKeys: [] };
    }
    const config =
      input.config ??
      (yield* Effect.try({
        try: () => resolveSyncBucketConfig(env),
        catch: (cause) =>
          cause instanceof BackupObjectStoreError
            ? cause
            : wrapError("failed to resolve CLAWQL_SYNC_BUCKET configuration", cause),
      }));
    if (!config) {
      return { configured: false, deletedKeys: [] };
    }
    const id = input.orgId.trim();
    if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
      return yield* Effect.fail(wrapError(`invalid orgId for sync bucket wipe: ${input.orgId}`));
    }
    const idLower = id.toLowerCase();
    const candidatePrefixes = Array.from(
      new Set([`${id}/`, `${idLower}/`, `orgs/${id}/`, `orgs/${idLower}/`])
    );
    const keysToDelete = new Set<string>();
    for (const prefix of candidatePrefixes) {
      const listed = yield* listBackupObjectsEffect({ prefix, config, env });
      for (const key of listed) {
        keysToDelete.add(key);
      }
    }
    const deletedKeys: string[] = [];
    for (const key of keysToDelete) {
      const res = yield* deleteBackupObjectEffect({ key, config, env });
      if (res.deleted) {
        deletedKeys.push(res.key);
      }
    }
    return { configured: true, deletedKeys };
  });
}

/**
 * Verify S3 Object Lock configuration via `GetObjectLockConfiguration`
 * (`GET /<bucket>?object-lock`). Requires `ObjectLockEnabled === "Enabled"` and
 * default retention (`COMPLIANCE` or `GOVERNANCE`) >= `minRetentionDays`.
 */
export function verifyS3ObjectLockEffect(input?: {
  readonly minRetentionDays?: number;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BucketLockVerificationResult, BackupObjectStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const env = input?.env ?? process.env;
      const config = input?.config ?? resolveBackupBucketConfig(env);
      if (!config) {
        throw wrapError("CLAWQL_BACKUP_BUCKET is required to verify S3 Object Lock");
      }
      const minDays =
        input?.minRetentionDays ?? (Number(env.CLAWQL_BACKUP_RETENTION_DAYS?.trim() || "35") || 35);

      const res = await signedS3Fetch({
        config,
        method: "GET",
        query: { "object-lock": "" },
      });
      const xml = await res.text().catch(() => "");
      if (!res.ok) {
        throw wrapError(
          `S3 Object Lock check failed for bucket ${config.bucket} (HTTP ${res.status}): ${xml.slice(0, 300)}`,
          undefined,
          res.status
        );
      }

      const enabled = extractXmlTag(xml, "ObjectLockEnabled");
      if (enabled !== "Enabled") {
        throw wrapError(
          `S3 bucket ${config.bucket} does not have ObjectLockEnabled=Enabled (got ${enabled ?? "missing"})`
        );
      }

      const mode = extractXmlTag(xml, "Mode");
      if (mode !== "COMPLIANCE" && mode !== "GOVERNANCE") {
        throw wrapError(
          `S3 bucket ${config.bucket} is missing a valid default Object Lock retention Mode (COMPLIANCE or GOVERNANCE; got ${mode ?? "missing"})`
        );
      }

      const daysRaw = extractXmlTag(xml, "Days");
      const yearsRaw = extractXmlTag(xml, "Years");
      let retentionDays = 0;
      if (daysRaw && Number.isFinite(Number(daysRaw))) {
        retentionDays = Number(daysRaw);
      } else if (yearsRaw && Number.isFinite(Number(yearsRaw))) {
        retentionDays = Number(yearsRaw) * 365;
      }

      if (retentionDays < minDays) {
        throw wrapError(
          `S3 bucket ${config.bucket} Object Lock default retention is ${retentionDays} days, below required minimum ${minDays} days`
        );
      }

      return {
        ok: true as const,
        provider: "s3" as const,
        bucket: config.bucket,
        mode,
        retentionDays,
        detail: `S3 Object Lock enabled (${mode}, ${retentionDays}d >= ${minDays}d)`,
      };
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError("failed to verify S3 Object Lock configuration", cause),
  });
}

type R2LockRule = {
  readonly id?: string;
  readonly prefix?: string;
  readonly enabled?: boolean;
  readonly condition?: {
    readonly type?: string;
    readonly maxAgeSeconds?: number;
    readonly date?: string;
  };
};

/**
 * Verify Cloudflare R2 bucket lock rules via
 * `GET /accounts/{accountId}/r2/buckets/{bucket}/lock`.
 * Asserts at least one enabled rule covers `prefix` with indefinite retention
 * or Age >= `minRetentionDays` days (or Date >= now + `minRetentionDays`).
 */
export function verifyCloudflareR2BucketLockEffect(input?: {
  readonly bucket?: string;
  readonly prefix?: string;
  readonly accountId?: string;
  readonly apiToken?: string;
  readonly apiBaseUrl?: string;
  readonly minRetentionDays?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BucketLockVerificationResult, BackupObjectStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const env = input?.env ?? process.env;
      const bucket = input?.bucket?.trim() || env.CLAWQL_BACKUP_BUCKET?.trim() || "";
      const accountId =
        input?.accountId?.trim() ||
        env.CLAWQL_R2_ACCOUNT_ID?.trim() ||
        env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
        "";
      const apiToken =
        input?.apiToken?.trim() ||
        env.CLAWQL_R2_API_TOKEN?.trim() ||
        env.CLOUDFLARE_API_TOKEN?.trim() ||
        "";
      const apiBase = (
        input?.apiBaseUrl?.trim() ||
        env.CLAWQL_R2_API_BASE_URL?.trim() ||
        "https://api.cloudflare.com/client/v4"
      ).replace(/\/+$/, "");
      const backupPrefix = (input?.prefix ?? env.CLAWQL_BACKUP_PREFIX?.trim() ?? "clawql-backups")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
      const minDays =
        input?.minRetentionDays ?? (Number(env.CLAWQL_BACKUP_RETENTION_DAYS?.trim() || "35") || 35);

      if (!bucket) throw wrapError("CLAWQL_BACKUP_BUCKET is required to verify R2 bucket lock");
      if (!accountId) {
        throw wrapError("CLAWQL_R2_ACCOUNT_ID is required to verify Cloudflare R2 bucket lock");
      }
      if (!apiToken) {
        throw wrapError("CLAWQL_R2_API_TOKEN is required to verify Cloudflare R2 bucket lock");
      }

      const url = `${apiBase}/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/lock`;
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          Accept: "application/json",
        },
      });
      const text = await res.text().catch(() => "");
      if (!res.ok) {
        throw wrapError(
          `Cloudflare R2 bucket lock API failed for ${bucket} (HTTP ${res.status}): ${text.slice(0, 300)}`,
          undefined,
          res.status
        );
      }

      let parsed: { success?: boolean; result?: { rules?: R2LockRule[] }; errors?: unknown };
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch (cause) {
        throw wrapError(`Cloudflare R2 bucket lock API returned invalid JSON for ${bucket}`, cause);
      }
      if (parsed.success !== true) {
        throw wrapError(
          `Cloudflare R2 bucket lock API returned success=false for ${bucket}: ${JSON.stringify(parsed.errors ?? parsed)}`
        );
      }

      const rules = Array.isArray(parsed.result?.rules) ? parsed.result.rules : [];
      const minSeconds = minDays * 86_400;
      const nowMs = Date.now();

      for (const rule of rules) {
        if (rule.enabled !== true) continue;
        const rulePrefix = (rule.prefix ?? "").replace(/^\/+/, "");
        const coversPrefix =
          rulePrefix === "" ||
          backupPrefix === rulePrefix.replace(/\/+$/, "") ||
          `${backupPrefix}/`.startsWith(rulePrefix);
        if (!coversPrefix) continue;

        const cond = rule.condition;
        if (!cond || typeof cond.type !== "string") continue;
        if (cond.type === "Indefinite") {
          return {
            ok: true as const,
            provider: "r2" as const,
            bucket,
            mode: "R2_INDEFINITE",
            retentionDays: null,
            indefinite: true,
            matchedRuleId: rule.id,
            detail: `Cloudflare R2 lock enabled (rule=${rule.id ?? "unnamed"}, Indefinite, prefix=${rulePrefix || "*"})`,
          };
        }
        if (cond.type === "Age" && typeof cond.maxAgeSeconds === "number") {
          if (cond.maxAgeSeconds >= minSeconds) {
            const days = Math.floor(cond.maxAgeSeconds / 86_400);
            return {
              ok: true as const,
              provider: "r2" as const,
              bucket,
              mode: "R2_AGE",
              retentionDays: days,
              matchedRuleId: rule.id,
              detail: `Cloudflare R2 lock enabled (rule=${rule.id ?? "unnamed"}, ${days}d >= ${minDays}d, prefix=${rulePrefix || "*"})`,
            };
          }
        }
        if (cond.type === "Date" && typeof cond.date === "string") {
          const untilMs = Date.parse(cond.date);
          if (Number.isFinite(untilMs) && untilMs >= nowMs + minSeconds * 1_000) {
            const days = Math.floor((untilMs - nowMs) / 86_400_000);
            return {
              ok: true as const,
              provider: "r2" as const,
              bucket,
              mode: "R2_DATE",
              retentionDays: days,
              matchedRuleId: rule.id,
              detail: `Cloudflare R2 lock enabled until ${cond.date} (rule=${rule.id ?? "unnamed"}, ${days}d >= ${minDays}d)`,
            };
          }
        }
      }

      throw wrapError(
        `Cloudflare R2 bucket ${bucket} has no enabled lock rule covering prefix "${backupPrefix}" with retention >= ${minDays} days (rules inspected: ${rules.length})`
      );
    },
    catch: (cause) =>
      cause instanceof BackupObjectStoreError
        ? cause
        : wrapError("failed to verify Cloudflare R2 bucket lock rules", cause),
  });
}

function isR2StorageEndpoint(endpoint: string | undefined): boolean {
  const raw = endpoint?.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "r2.cloudflarestorage.com" || host.endsWith(".r2.cloudflarestorage.com");
  } catch {
    return false;
  }
}

export function verifyBackupBucketLockEffect(input?: {
  readonly provider?: BucketLockProvider;
  readonly minRetentionDays?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BucketLockVerificationResult, BackupObjectStoreError> {
  const env = input?.env ?? process.env;
  const rawProvider = (input?.provider ??
    env.CLAWQL_BACKUP_LOCK_PROVIDER?.trim().toLowerCase() ??
    "auto") as BucketLockProvider;
  const isR2 =
    rawProvider === "r2" ||
    (rawProvider === "auto" &&
      (Boolean(env.CLAWQL_R2_ACCOUNT_ID?.trim() && env.CLAWQL_R2_API_TOKEN?.trim()) ||
        isR2StorageEndpoint(env.CLAWQL_BACKUP_ENDPOINT)));

  if (isR2) {
    return verifyCloudflareR2BucketLockEffect({
      minRetentionDays: input?.minRetentionDays,
      env,
    });
  }
  return verifyS3ObjectLockEffect({
    minRetentionDays: input?.minRetentionDays,
    env,
  });
}

export async function putBackupObject(input: {
  readonly key: string;
  readonly body: Buffer | string;
  readonly contentType?: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly key: string; readonly sha256: string; readonly bytes: number }> {
  return Effect.runPromise(putBackupObjectEffect(input));
}

export async function getBackupObject(input: {
  readonly key: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly key: string; readonly body: Buffer; readonly sha256: string }> {
  return Effect.runPromise(getBackupObjectEffect(input));
}

export async function listBackupObjects(input: {
  readonly prefix: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<readonly string[]> {
  return Effect.runPromise(listBackupObjectsEffect(input));
}

export async function deleteBackupObject(input: {
  readonly key: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly key: string; readonly deleted: boolean }> {
  return Effect.runPromise(deleteBackupObjectEffect(input));
}

export async function deleteSyncBucketOrgPrefix(input: {
  readonly orgId: string;
  readonly config?: BackupBucketConfig;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<SyncBucketOrgDeleteResult> {
  return Effect.runPromise(deleteSyncBucketOrgPrefixEffect(input));
}

export async function verifyBackupBucketLock(input?: {
  readonly provider?: BucketLockProvider;
  readonly minRetentionDays?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<BucketLockVerificationResult> {
  return Effect.runPromise(verifyBackupBucketLockEffect(input));
}

export class BackupObjectStoreService extends Context.Service<
  BackupObjectStoreService,
  {
    readonly put: typeof putBackupObjectEffect;
    readonly get: typeof getBackupObjectEffect;
    readonly list: typeof listBackupObjectsEffect;
    readonly delete: typeof deleteBackupObjectEffect;
    readonly verifyLock: typeof verifyBackupBucketLockEffect;
  }
>()("clawql/BackupObjectStoreService") {}

export const BackupObjectStoreLive = Layer.succeed(BackupObjectStoreService, {
  put: putBackupObjectEffect,
  get: getBackupObjectEffect,
  list: listBackupObjectsEffect,
  delete: deleteBackupObjectEffect,
  verifyLock: verifyBackupBucketLockEffect,
});

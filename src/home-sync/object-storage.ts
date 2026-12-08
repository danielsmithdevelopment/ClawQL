import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { Effect } from "effect";
import {
  loadResolvedHomeSyncConfigEffect,
  resolveSyncCredentials,
  resolveSyncEndpoint,
} from "./config.js";
import { syncProviderProfile } from "./providers.js";
import type { ResolvedHomeSyncConfig, SyncManifest } from "./types.js";

/** Thrown when If-Match / If-None-Match rejects a conditional PutObject. */
export class ObjectStoragePreconditionError extends Error {
  readonly name = "ObjectStoragePreconditionError";
  constructor(message = "object storage precondition failed") {
    super(message);
  }
}

/** Object exists but the provider returned no ETag — conditional writes are impossible. */
export class ObjectStorageMissingEtagError extends Error {
  readonly name = "ObjectStorageMissingEtagError";
  constructor(key: string) {
    super(
      `home-sync: object "${key}" exists but the provider returned no ETag, so conditional writes are not possible`
    );
  }
}

/** Provider rejected conditional headers (e.g. 501 NotImplemented). */
export class ObjectStorageConditionalNotSupportedError extends Error {
  readonly name = "ObjectStorageConditionalNotSupportedError";
  constructor(providerLabel: string) {
    super(
      `home-sync: ${providerLabel} does not support conditional PutObject (If-Match / If-None-Match); concurrent push safety requires a provider that does (R2 or S3), or set CLAWQL_SYNC_SINGLE_WRITER=1 for a single-home GCS vault`
    );
  }
}

export type PutConditionalOptions = {
  /** ETag from a prior get / manifest entry; PutObject uses IfMatch. */
  ifMatch?: string;
  /** Create-only: PutObject uses IfNoneMatch `*`. */
  ifNoneMatchStar?: boolean;
};

export type PutJsonOptions = PutConditionalOptions;

export type PutBytesOptions = PutConditionalOptions;

export type ObjectStorageClient = {
  getJson<T>(key: string): Promise<T | null>;
  /** Like getJson, plus the opaque ETag for conditional manifest writes. */
  getJsonWithEtag<T>(key: string): Promise<{ value: T; etag: string } | null>;
  /** Head-style ETag for an object key (null if missing). */
  getEtag(key: string): Promise<string | null>;
  /**
   * One GET of an object: body plus the provider ETag.
   * `etag` is null when the provider omits it. Null return means the key is missing.
   */
  getBytesWithEtag(key: string): Promise<{ body: Buffer; etag: string | null } | null>;
  putJson(key: string, body: unknown, opts?: PutJsonOptions): Promise<void>;
  getBytes(key: string): Promise<Buffer | null>;
  /** Returns the new object ETag when the provider supplies one. */
  putBytes(
    key: string,
    body: Buffer,
    contentType?: string,
    opts?: PutBytesOptions
  ): Promise<{ etag?: string }>;
  /** Audit U1: remove a tombstoned note from the shared bucket. */
  deleteObject(key: string): Promise<void>;
};

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function isPreconditionFailure(e: unknown): boolean {
  const err = e as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = err.$metadata?.httpStatusCode;
  const name = err.name ?? "";
  const code = err.Code ?? "";
  return (
    status === 412 ||
    name === "PreconditionFailed" ||
    code === "PreconditionFailed" ||
    name === "ConditionalRequestConflict" ||
    code === "ConditionalRequestConflict"
  );
}

function isNotImplemented(e: unknown): boolean {
  const err = e as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = err.$metadata?.httpStatusCode;
  const name = err.name ?? "";
  const code = err.Code ?? "";
  return status === 501 || name === "NotImplemented" || code === "NotImplemented";
}

function isNoSuchKey(e: unknown): boolean {
  const name = (e as { name?: string })?.name;
  const code = (e as { Code?: string })?.Code;
  const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return name === "NoSuchKey" || code === "NoSuchKey" || status === 404;
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  const stream = body as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function createObjectStorageClient(config: ResolvedHomeSyncConfig): ObjectStorageClient {
  const creds = resolveSyncCredentials(config);
  const endpoint = resolveSyncEndpoint(config);
  const profile = syncProviderProfile(config.provider);
  const clientConfig: S3ClientConfig = {
    credentials: creds,
    region: config.region ?? profile.defaultRegion ?? "us-east-1",
  };
  if (endpoint) {
    clientConfig.endpoint = endpoint;
    clientConfig.forcePathStyle = profile.forcePathStyle;
  }
  const client = new S3Client(clientConfig);
  const providerLabel = profile.label;

  async function getBytesWithEtag(
    key: string
  ): Promise<{ body: Buffer; etag: string | null } | null> {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      const body = await streamToBuffer(res.Body);
      const etag = res.ETag?.trim() || null;
      return { body, etag };
    } catch (e: unknown) {
      if (isNoSuchKey(e)) return null;
      throw e;
    }
  }

  return {
    async getJson<T>(key: string): Promise<T | null> {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
        const buf = await streamToBuffer(res.Body);
        if (!buf.length) return null;
        return JSON.parse(buf.toString("utf8")) as T;
      } catch (e: unknown) {
        if (isNoSuchKey(e)) return null;
        throw e;
      }
    },
    async getJsonWithEtag<T>(key: string): Promise<{ value: T; etag: string } | null> {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
        const buf = await streamToBuffer(res.Body);
        if (!buf.length) return null;
        const etag = res.ETag?.trim();
        if (!etag) throw new ObjectStorageMissingEtagError(key);
        return { value: JSON.parse(buf.toString("utf8")) as T, etag };
      } catch (e: unknown) {
        if (isNoSuchKey(e)) return null;
        throw e;
      }
    },
    async getEtag(key: string): Promise<string | null> {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
        const etag = res.ETag?.trim();
        return etag || null;
      } catch (e: unknown) {
        if (isNoSuchKey(e)) return null;
        throw e;
      }
    },
    async putJson(key: string, body: unknown, opts?: PutJsonOptions): Promise<void> {
      const payload = Buffer.from(`${JSON.stringify(body, null, 2)}\n`, "utf8");
      const conditional = Boolean(opts?.ifMatch || opts?.ifNoneMatchStar);
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: payload,
            ContentType: "application/json",
            ...(opts?.ifMatch ? { IfMatch: opts.ifMatch } : {}),
            ...(opts?.ifNoneMatchStar ? { IfNoneMatch: "*" } : {}),
          })
        );
      } catch (e: unknown) {
        if (conditional && isNotImplemented(e)) {
          throw new ObjectStorageConditionalNotSupportedError(providerLabel);
        }
        if (isPreconditionFailure(e)) throw new ObjectStoragePreconditionError();
        throw e;
      }
    },
    getBytes(key: string): Promise<Buffer | null> {
      return getBytesWithEtag(key).then((got) => (got ? got.body : null));
    },
    getBytesWithEtag,
    async putBytes(
      key: string,
      body: Buffer,
      contentType = "application/octet-stream",
      opts?: PutBytesOptions
    ): Promise<{ etag?: string }> {
      const conditional = Boolean(opts?.ifMatch || opts?.ifNoneMatchStar);
      try {
        const res = await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: body,
            ContentType: contentType,
            ...(opts?.ifMatch ? { IfMatch: opts.ifMatch } : {}),
            ...(opts?.ifNoneMatchStar ? { IfNoneMatch: "*" } : {}),
          })
        );
        const etag = res.ETag?.trim();
        return etag ? { etag } : {};
      } catch (e: unknown) {
        if (conditional && isNotImplemented(e)) {
          throw new ObjectStorageConditionalNotSupportedError(providerLabel);
        }
        if (isPreconditionFailure(e)) throw new ObjectStoragePreconditionError();
        throw e;
      }
    },
    async deleteObject(key: string): Promise<void> {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
      } catch (e: unknown) {
        if (isNoSuchKey(e)) return;
        throw e;
      }
    },
  };
}

export function createDefaultObjectStorageClientEffect(): Effect.Effect<
  { client: ObjectStorageClient; config: ResolvedHomeSyncConfig },
  Error
> {
  return Effect.gen(function* () {
    const config = yield* loadResolvedHomeSyncConfigEffect();
    return { client: createObjectStorageClient(config), config };
  });
}

/** Promise façade — prefer {@link createDefaultObjectStorageClientEffect}. */
export async function createDefaultObjectStorageClient(): Promise<{
  client: ObjectStorageClient;
  config: ResolvedHomeSyncConfig;
}> {
  return Effect.runPromise(createDefaultObjectStorageClientEffect());
}

export function fetchRemoteManifestEffect(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig
): Effect.Effect<SyncManifest | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      // getJson must not require an ETag — status/pull still work on providers
      // that omit ETag; only the conditional write path needs getJsonWithEtag.
      const raw = await client.getJson<SyncManifest>(config.manifestKey);
      if (!raw || raw.version !== 1 || typeof raw.files !== "object") return null;
      return raw;
    },
    catch: asError,
  });
}

/** Promise façade — prefer {@link fetchRemoteManifestEffect}. */
export async function fetchRemoteManifest(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig
): Promise<SyncManifest | null> {
  return Effect.runPromise(fetchRemoteManifestEffect(client, config));
}

export function contentTypeForRelPath(relPath: string): string {
  if (relPath.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (relPath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

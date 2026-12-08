/**
 * In-memory ObjectStorageClient for P9 concurrent-pusher properties.
 * Conditional putJson / putBytes honour If-Match / If-None-Match * like S3.
 */
import {
  ObjectStorageMissingEtagError,
  ObjectStoragePreconditionError,
  type ObjectStorageClient,
  type PutBytesOptions,
  type PutJsonOptions,
} from "./object-storage.js";

type JsonSlot = { body: string; etag: string };
type ByteSlot = { body: Buffer; etag: string };

export function createMemoryObjectStorageClient(opts?: {
  /** Simulate a provider that returns bodies without ETags. */
  omitEtag?: boolean;
}): ObjectStorageClient & {
  /** Test helper: current parsed JSON or null. */
  peekJson<T>(key: string): T | null;
} {
  const json = new Map<string, JsonSlot>();
  const bytes = new Map<string, ByteSlot>();
  let seq = 0;
  const omitEtag = Boolean(opts?.omitEtag);

  function nextEtag(): string {
    seq += 1;
    return `"mem-${seq}"`;
  }

  const client: ObjectStorageClient & { peekJson<T>(key: string): T | null } = {
    peekJson<T>(key: string): T | null {
      const slot = json.get(key);
      if (!slot) return null;
      return JSON.parse(slot.body) as T;
    },
    async getJson<T>(key: string): Promise<T | null> {
      const slot = json.get(key);
      if (!slot) return null;
      return JSON.parse(slot.body) as T;
    },
    async getJsonWithEtag<T>(key: string): Promise<{ value: T; etag: string } | null> {
      const slot = json.get(key);
      if (!slot) return null;
      if (omitEtag) throw new ObjectStorageMissingEtagError(key);
      return { value: JSON.parse(slot.body) as T, etag: slot.etag };
    },
    async getEtag(key: string): Promise<string | null> {
      const slot = bytes.get(key) ?? json.get(key);
      if (!slot) return null;
      if (omitEtag) return null;
      return slot.etag;
    },
    async putJson(key: string, body: unknown, putOpts?: PutJsonOptions): Promise<void> {
      const existing = json.get(key);
      if (putOpts?.ifNoneMatchStar) {
        if (existing) throw new ObjectStoragePreconditionError();
      } else if (putOpts?.ifMatch) {
        if (!existing || existing.etag !== putOpts.ifMatch) {
          throw new ObjectStoragePreconditionError();
        }
      }
      json.set(key, {
        body: `${JSON.stringify(body, null, 2)}\n`,
        etag: nextEtag(),
      });
    },
    async getBytes(key: string): Promise<Buffer | null> {
      const slot = bytes.get(key);
      return slot ? Buffer.from(slot.body) : null;
    },
    async getBytesWithEtag(key: string): Promise<{ body: Buffer; etag: string | null } | null> {
      const slot = bytes.get(key);
      if (!slot) return null;
      return { body: Buffer.from(slot.body), etag: omitEtag ? null : slot.etag };
    },
    async putBytes(
      key: string,
      body: Buffer,
      _contentType?: string,
      putOpts?: PutBytesOptions
    ): Promise<{ etag?: string }> {
      const existing = bytes.get(key);
      if (putOpts?.ifNoneMatchStar) {
        if (existing) throw new ObjectStoragePreconditionError();
      } else if (putOpts?.ifMatch) {
        if (!existing || existing.etag !== putOpts.ifMatch) {
          throw new ObjectStoragePreconditionError();
        }
      }
      const etag = nextEtag();
      bytes.set(key, { body: Buffer.from(body), etag });
      return omitEtag ? {} : { etag };
    },
    async deleteObject(key: string): Promise<void> {
      json.delete(key);
      bytes.delete(key);
    },
  };
  return client;
}

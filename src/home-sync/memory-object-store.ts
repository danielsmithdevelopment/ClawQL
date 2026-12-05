/**
 * In-memory ObjectStorageClient for P9 concurrent-pusher properties.
 * Conditional putJson honours If-Match / If-None-Match * like S3.
 */
import {
  ObjectStoragePreconditionError,
  type ObjectStorageClient,
  type PutJsonOptions,
} from "./object-storage.js";

type JsonSlot = { body: string; etag: string };

export function createMemoryObjectStorageClient(): ObjectStorageClient & {
  /** Test helper: current parsed JSON or null. */
  peekJson<T>(key: string): T | null;
} {
  const json = new Map<string, JsonSlot>();
  const bytes = new Map<string, Buffer>();
  let seq = 0;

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
      const withEtag = await client.getJsonWithEtag<T>(key);
      return withEtag?.value ?? null;
    },
    async getJsonWithEtag<T>(key: string): Promise<{ value: T; etag: string } | null> {
      const slot = json.get(key);
      if (!slot) return null;
      return { value: JSON.parse(slot.body) as T, etag: slot.etag };
    },
    async putJson(key: string, body: unknown, opts?: PutJsonOptions): Promise<void> {
      const existing = json.get(key);
      if (opts?.ifNoneMatchStar) {
        if (existing) throw new ObjectStoragePreconditionError();
      } else if (opts?.ifMatch) {
        if (!existing || existing.etag !== opts.ifMatch) {
          throw new ObjectStoragePreconditionError();
        }
      }
      json.set(key, {
        body: `${JSON.stringify(body, null, 2)}\n`,
        etag: nextEtag(),
      });
    },
    async getBytes(key: string): Promise<Buffer | null> {
      return bytes.get(key) ?? null;
    },
    async putBytes(key: string, body: Buffer): Promise<void> {
      bytes.set(key, body);
    },
    async deleteObject(key: string): Promise<void> {
      json.delete(key);
      bytes.delete(key);
    },
  };
  return client;
}

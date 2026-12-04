/**
 * WORM entry byte encoding for the hash dialect (RFC 8949 CBOR or legacy JSON).
 * Persistence backends may still store JSON; that is not this path.
 */

import { createHash } from "node:crypto";
import cbor from "cbor";
import { Context, Effect, Layer } from "effect";
import type { WORMEntry } from "./entry.js";

/** Sealed content that participates in the hash (excludes hash / acks / tee). */
export type WORMEntryPayload = Omit<WORMEntry, "hash" | "backendAcks" | "teeSignature">;

export type WormSerializationVersion = "json" | "cbor";

/**
 * Chain-level serialization marker (one switch, not per-entry).
 * @see docs/audit/clawql-audit-cbor-serialization-v0.1.md §5
 */
export type ChainMetadata = {
  serializationVersion: WormSerializationVersion;
  /** First index using `serializationVersion` after a one-time switch; null = whole chain. */
  versionChangedAtIndex: number | null;
};

export const DEFAULT_CBOR_CHAIN_METADATA: ChainMetadata = {
  serializationVersion: "cbor",
  versionChangedAtIndex: null,
};

export const LEGACY_JSON_CHAIN_METADATA: ChainMetadata = {
  serializationVersion: "json",
  versionChangedAtIndex: null,
};

/** Deep key-sort for deterministic JSON hashing (legacy dialect). */
export const sortKeysDeep = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = sortKeysDeep(obj[key]);
  }
  return out;
};

/**
 * Drop `undefined` so the hash dialect matches `JSON.stringify` persistence
 * round-trips (SQLite/Postgres/S3). CBOR otherwise encodes JS `undefined` as 0xf7.
 */
export const stripUndefinedDeep = (value: unknown): unknown => {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const next = stripUndefinedDeep(item);
      return next === undefined ? null : next;
    });
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const next = stripUndefinedDeep(obj[key]);
    if (next !== undefined) out[key] = next;
  }
  return out;
};

export const canonicalJSONSync = (value: unknown): string =>
  JSON.stringify(sortKeysDeep(stripUndefinedDeep(value)));

/**
 * RFC 8949 preferred-serialization / deterministic (canonical) CBOR for the
 * plain JSON-like values we seal. Bun's `cbor.encodeCanonical` is broken
 * (emits only the map header, e.g. `a7`) which collapses every seal hash —
 * kind wire 7/7b hit UNIQUE worm_entries.hash despite distinct ids.
 *
 * Not byte-identical to Node's `cbor.encodeCanonical` for every IEEE value:
 * this encoder treats `-0` as integer `0` (`Number.isInteger(-0)`), while Node
 * `cbor` typically emits a float encoding for `-0`. See C5 golden in
 * `serialization.test.ts`. For ordinary WORM payloads (no `-0` floats) the
 * encodings match when the host `cbor` package is healthy.
 */
const pushUint = (out: number[], major: number, n: number): void => {
  if (!Number.isInteger(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error(`CBOR integer out of range: ${n}`);
  }
  if (n < 24) {
    out.push((major << 5) | n);
  } else if (n < 0x100) {
    out.push((major << 5) | 24, n);
  } else if (n < 0x10000) {
    out.push((major << 5) | 25, (n >> 8) & 0xff, n & 0xff);
  } else if (n < 0x100000000) {
    out.push((major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  } else {
    // 64-bit big-endian for values up to MAX_SAFE_INTEGER
    const hi = Math.floor(n / 0x100000000);
    const lo = n >>> 0;
    out.push(
      (major << 5) | 27,
      (hi >>> 24) & 0xff,
      (hi >>> 16) & 0xff,
      (hi >>> 8) & 0xff,
      hi & 0xff,
      (lo >>> 24) & 0xff,
      (lo >>> 16) & 0xff,
      (lo >>> 8) & 0xff,
      lo & 0xff
    );
  }
};

const halfToNumber = (h: number): number => {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
};

/** Truncating f32→f16 (no round-to-even); we only accept when round-trip equals. */
const numberToHalfBits = (value: number): number | null => {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value, false);
  const x = view.getUint32(0, false);
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  const mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  if (exp === 0 && mant === 0) return sign;
  const halfExp = exp - 127 + 15;
  if (halfExp >= 31) return null;
  if (halfExp <= 0) return null;
  return sign | (halfExp << 10) | (mant >> 13);
};

/** Encode float with preferred (shortest) IEEE width that preserves the value. */
const encodeCborFloat = (value: number, out: number[]): void => {
  if (Number.isNaN(value)) {
    out.push(0xf9, 0x7e, 0x00);
    return;
  }
  if (value === Infinity) {
    out.push(0xf9, 0x7c, 0x00);
    return;
  }
  if (value === -Infinity) {
    out.push(0xf9, 0xfc, 0x00);
    return;
  }
  const half = numberToHalfBits(value);
  if (half !== null && Object.is(halfToNumber(half), value)) {
    out.push(0xf9, (half >> 8) & 0xff, half & 0xff);
    return;
  }
  const f32 = new DataView(new ArrayBuffer(4));
  f32.setFloat32(0, value, false);
  if (Object.is(f32.getFloat32(0, false), value)) {
    out.push(0xfa, f32.getUint8(0), f32.getUint8(1), f32.getUint8(2), f32.getUint8(3));
    return;
  }
  const f64 = new DataView(new ArrayBuffer(8));
  f64.setFloat64(0, value, false);
  out.push(
    0xfb,
    f64.getUint8(0),
    f64.getUint8(1),
    f64.getUint8(2),
    f64.getUint8(3),
    f64.getUint8(4),
    f64.getUint8(5),
    f64.getUint8(6),
    f64.getUint8(7)
  );
};

const encodeCborValue = (value: unknown, out: number[]): void => {
  if (value === null) {
    out.push(0xf6);
    return;
  }
  if (value === true) {
    out.push(0xf5);
    return;
  }
  if (value === false) {
    out.push(0xf4);
    return;
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      if (value >= 0) pushUint(out, 0, value);
      else pushUint(out, 1, -1 - value);
      return;
    }
    // Preferred float: shortest IEEE that round-trips (matches `cbor` package).
    encodeCborFloat(value, out);
    return;
  }
  if (typeof value === "string") {
    const utf8 = Buffer.from(value, "utf8");
    pushUint(out, 3, utf8.length);
    for (let i = 0; i < utf8.length; i++) out.push(utf8[i]!);
    return;
  }
  if (typeof value === "bigint") {
    if (value >= 0n) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("CBOR bigint too large for WORM seal");
      }
      pushUint(out, 0, Number(value));
    } else {
      const mag = -1n - value;
      if (mag > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("CBOR bigint too large for WORM seal");
      }
      pushUint(out, 1, Number(mag));
    }
    return;
  }
  if (Array.isArray(value)) {
    pushUint(out, 4, value.length);
    for (const item of value) encodeCborValue(item, out);
    return;
  }
  if (value instanceof Uint8Array) {
    pushUint(out, 2, value.length);
    for (let i = 0; i < value.length; i++) out.push(value[i]!);
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const pairs: { keyBytes: number[]; value: unknown }[] = [];
    for (const key of Object.keys(obj)) {
      const keyBytes: number[] = [];
      encodeCborValue(key, keyBytes);
      pairs.push({ keyBytes, value: obj[key] });
    }
    // Canonical: sort by encoded key bytes (RFC 8949 §4.2.1)
    pairs.sort((a, b) => {
      const aa = a.keyBytes;
      const bb = b.keyBytes;
      const n = Math.min(aa.length, bb.length);
      for (let i = 0; i < n; i++) {
        if (aa[i]! !== bb[i]!) return aa[i]! - bb[i]!;
      }
      return aa.length - bb.length;
    });
    pushUint(out, 5, pairs.length);
    for (const pair of pairs) {
      out.push(...pair.keyBytes);
      encodeCborValue(pair.value, out);
    }
    return;
  }
  throw new Error(`Unsupported CBOR seal type: ${typeof value}`);
};

export const encodeCanonicalCbor = (value: unknown): Uint8Array => {
  const out: number[] = [];
  encodeCborValue(value, out);
  return Uint8Array.from(out);
};

/**
 * Format in effect at `chainIndex` given one switch point.
 * Indices strictly before `versionChangedAtIndex` use the previous dialect.
 */
export const formatAtIndex = (
  meta: ChainMetadata,
  chainIndex: number
): WormSerializationVersion => {
  if (meta.versionChangedAtIndex === null) {
    return meta.serializationVersion;
  }
  const after = meta.serializationVersion;
  const before: WormSerializationVersion = after === "cbor" ? "json" : "cbor";
  return chainIndex < meta.versionChangedAtIndex ? before : after;
};

/**
 * Greenfield / unspecified → CBOR. Legacy JSON chains must pass explicit metadata.
 */
export const resolveChainMetadata = (
  explicit: ChainMetadata | undefined,
  _tip: WORMEntry | null = null
): ChainMetadata => {
  if (explicit) return explicit;
  return DEFAULT_CBOR_CHAIN_METADATA;
};

export const serializeWormEntry = (
  entry: WORMEntryPayload,
  version: WormSerializationVersion = "cbor"
): Effect.Effect<Uint8Array> =>
  Effect.sync(() => {
    // No assertWormSealPlainJson here: chain verify / recomputeEntryHash must
    // re-hash stored rows (including legacy lone-surrogate metadata) without
    // throwing. Append-time rejection lives in trail.ts + sealHashChainRecord.
    const normalized = stripUndefinedDeep(entry) as WORMEntryPayload;
    if (version === "cbor") {
      return encodeCanonicalCbor(normalized);
    }
    return new TextEncoder().encode(canonicalJSONSync(normalized));
  });

export const deserializeWormEntry = (
  bytes: Uint8Array,
  version: WormSerializationVersion = "cbor"
): Effect.Effect<WORMEntryPayload> =>
  Effect.sync(() => {
    if (version === "cbor") {
      return cbor.decodeFirstSync(Buffer.from(bytes)) as WORMEntryPayload;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as WORMEntryPayload;
  });

export const sha256HexBytes = (input: Uint8Array): Effect.Effect<string> =>
  Effect.sync(() => createHash("sha256").update(input).digest("hex"));

export class WormSerialization extends Context.Service<
  WormSerialization,
  {
    readonly metadata: ChainMetadata;
    readonly formatAt: (chainIndex: number) => WormSerializationVersion;
    readonly serialize: (
      entry: WORMEntryPayload,
      version?: WormSerializationVersion
    ) => Effect.Effect<Uint8Array>;
    readonly deserialize: (
      bytes: Uint8Array,
      version?: WormSerializationVersion
    ) => Effect.Effect<WORMEntryPayload>;
    readonly hashPayload: (
      entry: WORMEntryPayload,
      version: WormSerializationVersion
    ) => Effect.Effect<string>;
  }
>()("clawql-audit/WormSerialization") {}

export const makeWormSerializationLayer = (
  metadata: ChainMetadata
): Layer.Layer<WormSerialization> =>
  Layer.sync(WormSerialization, () =>
    WormSerialization.of({
      metadata,
      formatAt: (chainIndex) => formatAtIndex(metadata, chainIndex),
      serialize: (entry, version = metadata.serializationVersion) =>
        serializeWormEntry(entry, version),
      deserialize: (bytes, version = metadata.serializationVersion) =>
        deserializeWormEntry(bytes, version),
      hashPayload: (entry, version) =>
        Effect.gen(function* () {
          const bytes = yield* serializeWormEntry(entry, version);
          return yield* sha256HexBytes(bytes);
        }),
    })
  );

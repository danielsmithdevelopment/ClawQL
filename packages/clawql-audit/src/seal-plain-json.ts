/**
 * C3 / C4 — reject seal payloads that would collapse or collide under CBOR/JSON.
 *
 * - C3: only plain objects (`Object.prototype` or null-prototype), arrays, and
 *   JSON primitives. `Date` / `Error` / `Map` / class instances are rejected
 *   (otherwise `Object.keys` yields `{}` and every instance seals identically).
 * - C4: strings must be well-formed Unicode (`String.prototype.isWellFormed`).
 *   Lone surrogates are rejected so they cannot collide with U+FFFD after UTF-8.
 * - Non-finite numbers (`NaN`, `±Infinity`) are rejected: they seal as floats but
 *   `JSON.stringify` turns them into `null`, so stored/re-verified bytes diverge.
 * - `bigint` is rejected: CBOR can seal it, but `JSON.stringify` throws at storage.
 */

export class WormSealValueError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string, message: string) {
    super(`${message} (at ${fieldPath})`);
    this.name = "WormSealValueError";
    this.fieldPath = fieldPath;
  }
}

function protoName(value: object): string {
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return "null";
  if (proto === Object.prototype) return "Object";
  const ctor = (proto as { constructor?: { name?: string } }).constructor?.name;
  return ctor && ctor.length > 0 ? ctor : "unknown";
}

/**
 * Walk `value` and throw {@link WormSealValueError} naming the first bad field.
 * Call at WORM append (and seal) before hashing.
 */
export function assertWormSealPlainJson(value: unknown, fieldPath = "$"): void {
  if (value === null || value === undefined) return;

  const t = typeof value;
  if (t === "boolean") return;
  if (t === "bigint") {
    throw new WormSealValueError(
      fieldPath,
      "bigint rejected (JSON.stringify throws after seal; use a number or string)"
    );
  }
  if (t === "number") {
    if (!Number.isFinite(value as number)) {
      throw new WormSealValueError(
        fieldPath,
        "non-finite number rejected (NaN/Infinity do not round-trip through JSON)"
      );
    }
    return;
  }

  if (t === "string") {
    const s = value as string;
    if (typeof s.isWellFormed === "function" && !s.isWellFormed()) {
      throw new WormSealValueError(
        fieldPath,
        "ill-formed Unicode string rejected (lone surrogates are not allowed)"
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertWormSealPlainJson(value[i], `${fieldPath}[${i}]`);
    }
    return;
  }

  if (t === "object") {
    const obj = value as object;
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new WormSealValueError(
        fieldPath,
        `non-plain object rejected (prototype ${protoName(obj)}; only plain Object or null-prototype allowed)`
      );
    }
    // Own enumerable string keys only (matches seal Object.keys walk).
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      assertWormSealPlainJson(key, `${fieldPath}.${key}#key`);
      assertWormSealPlainJson((obj as Record<string, unknown>)[key], `${fieldPath}.${key}`);
    }
    return;
  }

  throw new WormSealValueError(fieldPath, `unsupported type ${t} rejected`);
}

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("storage backends never reseal", () => {
  it("postgres.ts, s3.ts, and sqlite.ts do not import seal/serialize", () => {
    for (const name of ["postgres.ts", "s3.ts", "sqlite.ts"] as const) {
      const src = readFileSync(join(here, name), "utf8");
      // Comments may name the seal entrypoint; imports must not.
      expect(src).not.toMatch(
        /^\s*import\s+[\s\S]*?(sealHashChainRecord|encodeCanonicalCbor|serializeWormEntry)/m
      );
      expect(src).not.toMatch(/from\s+["'][^"']*(serialization|cbor-canonical)["']/);
      expect(src).toMatch(/Never reseal|already-sealed|Stores already-sealed/i);
    }
  });
});

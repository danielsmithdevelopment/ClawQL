/**
 * P6 — Documents file-roots parity with memory read-guard forbidden-root policy
 * (seed 776c9220c duplicated copies must not drift on `/`, home, CLAWQL_HOME).
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  filterConfiguredFileRoots,
  isForbiddenAllowlistedFile,
  isForbiddenFileRoot,
} from "./file-roots.js";

describe("P6 documents file-roots containment (776c9220c)", () => {
  it("/, CLAWQL_HOME, and filtered lists never yield forbidden roots", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9-]{1,8}$/), (suffix) => {
        const clawHome = join(tmpdir(), `clawql-docs-home-${suffix}`);
        const ok = join(tmpdir(), `clawql-docs-ok-${suffix}`);
        expect(isForbiddenFileRoot("/", { CLAWQL_HOME: clawHome })).toBe(true);
        expect(isForbiddenFileRoot(clawHome, { CLAWQL_HOME: clawHome })).toBe(true);
        expect(isForbiddenFileRoot(ok, { CLAWQL_HOME: clawHome })).toBe(false);
        expect(
          filterConfiguredFileRoots(["/", clawHome, ok, "  "], { CLAWQL_HOME: clawHome })
        ).toEqual([ok]);
      }),
      { numRuns: 40 }
    );
  });

  it("credential-like files under an allowlisted root are forbidden", () => {
    const root = join(tmpdir(), "clawql-docs-root");
    fc.assert(
      fc.property(
        fc.constantFrom(
          "clawql.env",
          "providers.json",
          "api-keys.json",
          "id_rsa",
          "id_ed25519",
          "credentials",
          "secret.pem",
          "tls.key",
          ".env",
          ".env.local"
        ),
        (base) => {
          expect(isForbiddenAllowlistedFile(join(root, base), root)).toBe(true);
        }
      ),
      { numRuns: 30 }
    );
  });
});

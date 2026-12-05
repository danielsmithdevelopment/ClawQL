/**
 * P6 — Documents file-roots + pdf/anydoc read-path (seed 776c9220c).
 */
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { readAnydocPathAllowlisted } from "../anydoc/read-path.js";
import { readPdfPathAllowlisted } from "../pdf-inspector/read-path.js";
import {
  filterConfiguredFileRoots,
  isForbiddenAllowlistedFile,
  isForbiddenFileRoot,
} from "./file-roots.js";

afterEach(() => {
  delete process.env.CLAWQL_PDF_INSPECTOR_FILE_ROOTS;
  delete process.env.CLAWQL_ANYDOC_FILE_ROOTS;
  delete process.env.CLAWQL_HOME;
});

describe("P6 documents file-roots containment (776c9220c)", () => {
  it("/, CLAWQL_HOME never survive filterConfiguredFileRoots", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9-]{1,8}$/), (suffix) => {
        const clawHome = join(tmpdir(), `clawql-docs-home-${suffix}`);
        const ok = join(tmpdir(), `clawql-docs-ok-${suffix}`);
        expect(isForbiddenFileRoot("/", { CLAWQL_HOME: clawHome })).toBe(true);
        expect(isForbiddenFileRoot(clawHome, { CLAWQL_HOME: clawHome })).toBe(true);
        expect(filterConfiguredFileRoots(["/", clawHome, ok], { CLAWQL_HOME: clawHome })).toEqual([
          ok,
        ]);
      }),
      { numRuns: 30 }
    );
  });

  it("credential-like files under an allowlisted root are forbidden", () => {
    const root = join(tmpdir(), "clawql-docs-root");
    for (const base of ["clawql.env", "providers.json", "id_rsa", "secret.pem", ".env"]) {
      expect(isForbiddenAllowlistedFile(join(root, base), root)).toBe(true);
    }
  });

  it("pdf and anydoc read-paths refuse symlink outside allowed root", async () => {
    const allowed = await mkdtemp(join(tmpdir(), "clawql-p6-docs-ok-"));
    const outside = await mkdtemp(join(tmpdir(), "clawql-p6-docs-out-"));
    process.env.CLAWQL_PDF_INSPECTOR_FILE_ROOTS = allowed;
    process.env.CLAWQL_ANYDOC_FILE_ROOTS = allowed;
    process.env.CLAWQL_HOME = join(tmpdir(), "clawql-p6-docs-home");

    await writeFile(join(outside, "secret.pdf"), "%PDF-1.4 secret\n", "utf8");
    await writeFile(join(outside, "secret.docx"), "secret-doc\n", "utf8");
    await symlink(join(outside, "secret.pdf"), join(allowed, "leak.pdf"));
    await symlink(join(outside, "secret.docx"), join(allowed, "leak.docx"));

    await expect(readPdfPathAllowlisted(join(allowed, "leak.pdf"))).rejects.toThrow(
      /escapes allowlist|not found|secret/
    );
    await expect(readAnydocPathAllowlisted(join(allowed, "leak.docx"))).rejects.toThrow(
      /escapes allowlist|not found|secret/
    );
  });
});

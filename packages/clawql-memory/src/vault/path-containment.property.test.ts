/**
 * P6 — Path containment (seeds 776c9220c / d835cc624).
 *
 * Random paths must either resolve under the vault/Memory root or be rejected:
 * `..`, absolute forms, NUL, empty segments, mixed separators, symlink escapes.
 * U2: after a successful guard, reads use the realpath-checked absolute path.
 */
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertSafeVaultMemoryRead,
  filterConfiguredFileRoots,
  isDeniedVaultSecretRel,
  isForbiddenFileRoot,
} from "./read-guard.js";
import { readVaultTextFileAtAbsolute, resolveVaultPath } from "./utils.js";

const SAFE_SEG = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,10}$/);

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

describe("P6 vault path containment (776c9220c / d835cc624)", () => {
  it("resolveVaultPath rejects .., absolute-ish, and empty; safe paths stay under root", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "../etc/passwd",
          "../../x",
          "Memory/../vault/x",
          "Memory/../../outside",
          "",
          "Memory/foo/../bar.md"
        ),
        (bad) => {
          expect(() => resolveVaultPath("/tmp/vault-root", bad)).toThrow(/Invalid|escapes/);
        }
      ),
      { numRuns: 40 }
    );

    fc.assert(
      fc.property(
        fc.array(SAFE_SEG, { minLength: 1, maxLength: 4 }),
        fc.constantFrom(".md", ".cqk", ".txt"),
        (segs, ext) => {
          const root = "/tmp/clawql-vault-prop";
          const rel = `${segs.join("/")}${ext}`;
          const abs = resolveVaultPath(root, rel);
          expect(isUnder(root, abs)).toBe(true);
          // Mixed separators normalize to under-root.
          const mixed = rel.replace(/\//g, "\\");
          expect(isUnder(root, resolveVaultPath(root, mixed))).toBe(true);
        }
      ),
      { numRuns: 80 }
    );
  });

  it("assertSafeVaultMemoryRead: escapes and secrets refuse; Memory/*.md allows", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-rg-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await mkdir(join(root, "vault"), { recursive: true });
    await writeFile(join(root, "Memory", "ok.md"), "# ok\n", "utf8");
    await writeFile(join(root, "vault", "providers.json"), "secret\n", "utf8");

    await expect(assertSafeVaultMemoryRead(root, "Memory/ok.md")).resolves.toMatchObject({
      relativePath: "Memory/ok.md",
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "../vault/providers.json",
          "Memory/../vault/providers.json",
          "vault/providers.json",
          "Auth/api-keys.json",
          "worm/x",
          "Memory/note.txt",
          "Memory/.hidden.md",
          "/etc/passwd",
          "Memory/../../etc/passwd"
        ),
        async (bad) => {
          await expect(assertSafeVaultMemoryRead(root, bad)).rejects.toThrow();
        }
      ),
      { numRuns: 30 }
    );
  });

  it("776c9220c: symlink out of Memory/ is refused (symlink_escape)", async () => {
    await fc.assert(
      fc.asyncProperty(SAFE_SEG, async (name) => {
        const root = await mkdtemp(join(tmpdir(), "clawql-p6-sym-"));
        await mkdir(join(root, "Memory"), { recursive: true });
        await mkdir(join(root, "vault"), { recursive: true });
        const secret = join(root, "vault", "providers.json");
        await writeFile(secret, "secret\n", "utf8");
        const leakName = `${name}.md`;
        await symlink(secret, join(root, "Memory", leakName));
        await expect(assertSafeVaultMemoryRead(root, `Memory/${leakName}`)).rejects.toThrow(
          /symlink escape|secret|path_denied|Invalid/
        );
      }),
      { numRuns: 12 }
    );
  });

  it("d835cc624 U2: successful guard absolutePath stays under Memory and is readable", async () => {
    await fc.assert(
      fc.asyncProperty(SAFE_SEG, async (name) => {
        const root = await mkdtemp(join(tmpdir(), "clawql-p6-u2-"));
        await mkdir(join(root, "Memory", "notes"), { recursive: true });
        const rel = `Memory/notes/${name}.md`;
        const body = `# ${name}\n`;
        await writeFile(join(root, rel), body, "utf8");

        const checked = await assertSafeVaultMemoryRead(root, rel);
        expect(isUnder(join(root, "Memory"), checked.absolutePath)).toBe(true);
        // U2: read the checked absolute path, not a second resolve of the user string.
        const text = await readVaultTextFileAtAbsolute(root, checked.absolutePath);
        expect(text).toBe(body);

        // Absolute path outside vault refuses.
        await expect(
          readVaultTextFileAtAbsolute(root, join(tmpdir(), "outside.md"))
        ).rejects.toThrow(/escapes/);
      }),
      { numRuns: 10 }
    );
  });

  it("forbidden roots never survive filterConfiguredFileRoots", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant("/"),
            fc.constant(tmpdir()),
            SAFE_SEG.map((s) => join(tmpdir(), `clawql-ok-${s}`))
          ),
          { minLength: 1, maxLength: 5 }
        ),
        (roots) => {
          const clawHome = join(tmpdir(), "clawql-home-p6");
          const filtered = filterConfiguredFileRoots([...roots, clawHome, "/"], {
            CLAWQL_HOME: clawHome,
          });
          expect(filtered.every((r) => !isForbiddenFileRoot(r, { CLAWQL_HOME: clawHome }))).toBe(
            true
          );
          expect(filtered.includes("/")).toBe(false);
          expect(filtered.includes(clawHome)).toBe(false);
        }
      ),
      { numRuns: 40 }
    );
  });

  it("secret relative paths are always denied", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "vault/x",
          "Auth/y",
          "worm/z",
          "pending-executions/a",
          "sources/b",
          ".clawql/c",
          "clawql.env",
          "providers.json",
          "Memory/.git/config"
        ),
        (rel) => {
          expect(isDeniedVaultSecretRel(rel)).toBe(true);
        }
      ),
      { numRuns: 30 }
    );
  });
});

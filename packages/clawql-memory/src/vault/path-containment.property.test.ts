/**
 * P6 — Path containment (seeds 776c9220c / d835cc624).
 *
 * Random hostile paths must be rejected or resolve under the vault/Memory root.
 * Includes symlink-swap TOCTOU after the guard (O_NOFOLLOW + ino/dev).
 */
import { mkdir, mkdtemp, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Effect } from "effect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { executeReadAroundEffect } from "../recall/read-around.js";
import { NAMED_BAD_PATHS, hostilePathArb } from "../../../../src/testing/hostile-path-arb.js";
import {
  assertSafeVaultMemoryRead,
  filterConfiguredFileRoots,
  isDeniedVaultSecretRel,
  isForbiddenFileRoot,
} from "./read-guard.js";
import { readVaultTextFileAtAbsolute, resolveVaultPath } from "./utils.js";

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

function tryResolveVault(root: string, path: string): string | "reject" {
  try {
    return resolveVaultPath(root, path);
  } catch {
    return "reject";
  }
}

describe("P6 vault path containment (776c9220c / d835cc624)", () => {
  it("hostile paths: resolveVaultPath rejects or stays under root", () => {
    const root = "/tmp/clawql-vault-prop";
    fc.assert(
      fc.property(hostilePathArb, (path) => {
        const out = tryResolveVault(root, path);
        if (out === "reject") return;
        expect(isUnder(root, out)).toBe(true);
      }),
      { numRuns: 200 }
    );
    for (const bad of NAMED_BAD_PATHS) {
      const out = tryResolveVault(root, bad);
      if (out !== "reject") expect(isUnder(root, out)).toBe(true);
    }
  });

  it("hostile paths: assertSafeVaultMemoryRead rejects or stays under Memory/ non-secret", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-rg-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await writeFile(join(root, "Memory", "seed.md"), "# seed\n", "utf8");

    await fc.assert(
      fc.asyncProperty(hostilePathArb, async (path) => {
        try {
          const ok = await assertSafeVaultMemoryRead(root, path);
          expect(isUnder(join(root, "Memory"), ok.absolutePath)).toBe(true);
          expect(isDeniedVaultSecretRel(ok.relativePath)).toBe(false);
          expect(ok.relativePath.replace(/\\/g, "/").startsWith("Memory/")).toBe(true);
        } catch {
          // rejected — ok
        }
      }),
      { numRuns: 120 }
    );
  });

  it("named examples: escapes and secrets refuse; Memory/*.md allows", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-named-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await mkdir(join(root, "vault"), { recursive: true });
    await writeFile(join(root, "Memory", "ok.md"), "# ok\n", "utf8");
    await writeFile(join(root, "vault", "providers.json"), "secret\n", "utf8");

    await expect(assertSafeVaultMemoryRead(root, "Memory/ok.md")).resolves.toMatchObject({
      relativePath: "Memory/ok.md",
    });
    for (const bad of [
      "../vault/providers.json",
      "Memory/../vault/providers.json",
      "vault/providers.json",
      "Auth/api-keys.json",
      "Memory/note.txt",
      "Memory/.hidden.md",
    ]) {
      await expect(assertSafeVaultMemoryRead(root, bad)).rejects.toThrow();
    }
  });

  it("776c9220c: symlink out of Memory/ is refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-sym-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await mkdir(join(root, "vault"), { recursive: true });
    const secret = join(root, "vault", "providers.json");
    await writeFile(secret, "secret\n", "utf8");
    await symlink(secret, join(root, "Memory", "leak.md"));
    await expect(assertSafeVaultMemoryRead(root, "Memory/leak.md")).rejects.toThrow(
      /symlink escape|secret|path_denied|Invalid/
    );
  });

  it("d835cc624 / P6: symlink swapped after guard → read rejects (O_NOFOLLOW)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-toctou-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await mkdir(join(root, "vault"), { recursive: true });
    const noteRel = "Memory/note.md";
    const noteAbs = join(root, noteRel);
    await writeFile(noteAbs, "# honest\n", "utf8");
    await writeFile(join(root, "vault", "providers.json"), "SECRET_TOKEN\n", "utf8");

    const checked = await assertSafeVaultMemoryRead(root, noteRel);
    // Swap the note for a symlink to the secret between check and use.
    await unlink(noteAbs);
    await symlink(join(root, "vault", "providers.json"), noteAbs);

    await expect(
      readVaultTextFileAtAbsolute(root, checked.absolutePath, {
        ino: checked.ino,
        dev: checked.dev,
      })
    ).rejects.toThrow(/symlink|O_NOFOLLOW|identity changed|TOCTOU/i);
  });

  it("d835cc624 U2: successful guard absolutePath is readable with identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-u2-"));
    await mkdir(join(root, "Memory", "notes"), { recursive: true });
    const rel = "Memory/notes/alpha.md";
    const body = "# alpha\n";
    await writeFile(join(root, rel), body, "utf8");
    const checked = await assertSafeVaultMemoryRead(root, rel);
    const text = await readVaultTextFileAtAbsolute(root, checked.absolutePath, {
      ino: checked.ino,
      dev: checked.dev,
    });
    expect(text).toBe(body);
  });

  it("read_around refuses vault escapes (776c9220c / d835cc624)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-p6-ra-"));
    await mkdir(join(root, "Memory"), { recursive: true });
    await mkdir(join(root, "vault"), { recursive: true });
    await writeFile(join(root, "vault", "providers.json"), '{"k":1}\n', "utf8");
    const doc = `# Handbook

## Protocols

The orchid protocol identifier is orchid-77.
`;
    await writeFile(join(root, "Memory", "ok.md"), doc, "utf8");

    for (const path of ["vault/providers.json", "Memory/../vault/providers.json", "../x"]) {
      const err = await Effect.runPromise(
        executeReadAroundEffect(root, { path }).pipe(Effect.flip)
      );
      const text = JSON.stringify(err);
      expect(text).toMatch(/secret|non-note|Memory|Invalid|Vault|path/i);
    }

    const ok = await Effect.runPromise(
      executeReadAroundEffect(root, {
        path: "Memory/ok.md",
        chunkText: "orchid-77",
        tokenBudget: 200,
      })
    );
    expect(ok).toMatchObject({ ok: true, path: "Memory/ok.md" });
  });

  it("forbidden roots never survive filterConfiguredFileRoots", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9-]{1,8}$/), (suffix) => {
        const clawHome = join(tmpdir(), `clawql-home-p6-${suffix}`);
        const ok = join(tmpdir(), `clawql-ok-p6-${suffix}`);
        const filtered = filterConfiguredFileRoots(["/", clawHome, ok], {
          CLAWQL_HOME: clawHome,
        });
        expect(filtered.every((r) => !isForbiddenFileRoot(r, { CLAWQL_HOME: clawHome }))).toBe(
          true
        );
        expect(filtered).toEqual([ok]);
      }),
      { numRuns: 30 }
    );
  });
});

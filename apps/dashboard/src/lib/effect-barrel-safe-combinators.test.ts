/**
 * Next auto-transpiles `effect` and its `__barrel_optimize__` only re-exports a
 * subset (no `catchAll` / `either`). Integrity and cleanup paths must recover
 * with barrel-safe combinators (`catch`, `orElseSucceed`, …) — see
 * `next.config.mjs` serverExternalPackages note.
 *
 * Vitest loads the full `effect` package from Node, so a `typeof Effect.x`
 * check cannot observe barrel stripping. The guard here is source scan (+
 * dashboard ESLint) plus a behavioral recovery exercise — not a Next build
 * simulation.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

/** Names Next's barrel optimize has stripped; do not recover with these. */
const BARREL_UNSAFE = ["catchAll", "either"] as const;

function walkNonTestTsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walkNonTestTsFiles(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".test.tsx")) {
      out.push(path);
    }
  }
  return out;
}

/** Catch Effect.x, named imports from effect*, and `const { x } = Effect`. */
function findBarrelUnsafeHits(text: string, file: string): string[] {
  const hits: string[] = [];
  for (const name of BARREL_UNSAFE) {
    if (new RegExp(`\\bEffect\\.${name}\\b`).test(text)) {
      hits.push(`${file}: Effect.${name}`);
    }
    if (
      new RegExp(
        `import\\s*(?:type\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["']effect(?:\\/[^"']*)?["']`
      ).test(text)
    ) {
      hits.push(`${file}: named import ${name} from effect`);
    }
    if (new RegExp(`\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*Effect\\b`).test(text)) {
      hits.push(`${file}: destructure ${name} from Effect`);
    }
  }
  return hits;
}

describe("Effect barrel-safe recovery (dashboard)", () => {
  it("exercises catch + orElseSucceed on a failure path", async () => {
    const recovered = await Effect.runPromise(
      Effect.fail(new Error("forced")).pipe(
        Effect.catch(() => Effect.succeed("from-catch")),
        Effect.orElseSucceed(() => "unused")
      )
    );
    expect(recovered).toBe("from-catch");

    const fallback = await Effect.runPromise(
      Effect.fail(new Error("forced")).pipe(Effect.orElseSucceed(() => "from-orElseSucceed"))
    );
    expect(fallback).toBe("from-orElseSucceed");
  });

  it("bans catchAll / either under Effect., named effect imports, and Effect destructure", () => {
    const root = join(__dirname, "..");
    const hits: string[] = [];
    for (const file of walkNonTestTsFiles(root)) {
      hits.push(...findBarrelUnsafeHits(readFileSync(file, "utf8"), file));
    }
    expect(hits).toEqual([]);
  });

  it("scanner catches namespace, named-import, and destructure shapes", () => {
    expect(findBarrelUnsafeHits(`Effect.catchAll(() => Effect.void)`, "a.ts")).toEqual([
      "a.ts: Effect.catchAll",
    ]);
    expect(findBarrelUnsafeHits(`import { catchAll } from "effect"`, "b.ts")).toEqual([
      "b.ts: named import catchAll from effect",
    ]);
    expect(findBarrelUnsafeHits(`import { either } from "effect/Effect"`, "c.ts")).toEqual([
      "c.ts: named import either from effect",
    ]);
    expect(findBarrelUnsafeHits(`const { catchAll } = Effect`, "d.ts")).toEqual([
      "d.ts: destructure catchAll from Effect",
    ]);
    expect(findBarrelUnsafeHits(`Effect.catch(() => Effect.void)`, "ok.ts")).toEqual([]);
  });
});

/**
 * Next auto-transpiles `effect` and its `__barrel_optimize__` only re-exports a
 * subset (no `catchAll` / `either`). Integrity and cleanup paths must recover
 * with the combinators below — see `next.config.mjs` serverExternalPackages note.
 *
 * This file is the executable companion to that comment: if a needed export is
 * missing from the Effect namespace we import, CI fails instead of a production
 * recovery branch throwing `X is not a function`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

/** Recovery / integrity combinators actually used under apps/dashboard/src. */
const BARREL_SAFE_RECOVERY = [
  "catch",
  "catchTag",
  "orElseSucceed",
  "mapError",
  "tapError",
] as const;

/** Names Next's barrel optimize has stripped; do not recover with these. */
const BARREL_UNSAFE = ["catchAll", "either"] as const;

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walkTsFiles(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".test.tsx")) {
      out.push(path);
    }
  }
  return out;
}

describe("Effect barrel-safe recovery combinators (dashboard)", () => {
  it("exposes the recovery set as functions on the Effect namespace", () => {
    for (const name of BARREL_SAFE_RECOVERY) {
      expect(typeof Effect[name], `Effect.${name}`).toBe("function");
    }
  });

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

  it("does not call Effect.catchAll / Effect.either in dashboard sources", () => {
    const root = join(__dirname, "..");
    const hits: string[] = [];
    for (const file of walkTsFiles(root)) {
      const text = readFileSync(file, "utf8");
      for (const name of BARREL_UNSAFE) {
        const re = new RegExp(`\\bEffect\\.${name}\\b`);
        if (re.test(text)) hits.push(`${file}: Effect.${name}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

/** Gateway and package suite with JSON state in Postgres. See scripts/testing/postgres-state. */
import { globSync } from "node:fs";
import { mergeConfig } from "vitest/config";

import {
  needsWholeDatabase,
  postgresStateMode,
} from "./scripts/testing/postgres-state/vitest-config.mjs";
import base from "./vitest.config.ts";

const exclude = globSync("{src,packages/*/src}/**/*.test.ts", { cwd: base.root }).filter((path) =>
  needsWholeDatabase(`${base.root}/${path}`)
);

export default mergeConfig(base, mergeConfig(postgresStateMode(), { test: { exclude } }));

/** Dashboard unit and wire suites with state in Postgres. See scripts/testing/postgres-state. */
import { globSync } from "node:fs";
import { mergeConfig } from "vitest/config";

import {
  needsWholeDatabase,
  postgresStateMode,
} from "../../scripts/testing/postgres-state/vitest-config.mjs";
import wire from "./vitest.d6b-wire.config.ts";
import unit from "./vitest.config.ts";

const alone = globSync("src/**/*.test.ts", { cwd: unit.root }).filter((path) =>
  needsWholeDatabase(`${unit.root}/${path}`)
);
const unitExclude = unit.test.exclude.filter((pattern) => !wire.test.include.includes(pattern));

export default mergeConfig(
  { ...unit, test: { ...unit.test, exclude: [...unitExclude, ...alone] } },
  postgresStateMode()
);

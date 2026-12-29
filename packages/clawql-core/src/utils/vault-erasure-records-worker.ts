/** Test worker: records many deletions in one vault, to race another process. */
import { Effect } from "effect";

import { resetStatePostgresPoolForTests } from "./postgres-json-state.js";
import {
  appendErasureDenyRecordEffect,
  appendErasureTombstoneRecordEffect,
} from "./vault-erasure-records.js";

const [vault, name, count] = process.argv.slice(2);
if (!vault || !name || !count) {
  console.error("usage: vault-erasure-records-worker <vault> <name> <count>");
  process.exit(2);
}

for (let i = 0; i < Number(count); i++) {
  const id = `${name}-${i}`;
  await Effect.runPromise(appendErasureTombstoneRecordEffect(vault, { path: `Memory/${id}.md` }));
  await Effect.runPromise(appendErasureDenyRecordEffect(vault, { contentHash: id, pathId: id }));
}
await resetStatePostgresPoolForTests();

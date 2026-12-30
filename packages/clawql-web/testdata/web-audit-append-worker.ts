import { runAppendWorker } from "../../../scripts/testing/audit-append/worker.mjs";
import { JsonlWebWormStore } from "../src/audit/worm.js";

const store = new JsonlWebWormStore();

await runAppendWorker((id) =>
  store.append({ type: "WEB_SEARCH", ts: new Date().toISOString(), query: id })
);

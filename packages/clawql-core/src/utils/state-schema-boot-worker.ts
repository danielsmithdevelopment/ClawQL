import { writeJsonObjectFileAtomic } from "./atomic-json-file.js";
import { bootstrapStateSchemaAsAdmin } from "./postgres-json-state.js";

const path = process.argv[2];
if (!path) {
  console.error("usage: state-schema-boot-worker <path>");
  process.exit(2);
}

await bootstrapStateSchemaAsAdmin();
await writeJsonObjectFileAtomic(path, { boot: true });

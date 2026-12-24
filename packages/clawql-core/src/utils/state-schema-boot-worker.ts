import { writeJsonObjectFileAtomic } from "./atomic-json-file.js";

const path = process.argv[2];
if (!path) {
  console.error("usage: state-schema-boot-worker <path>");
  process.exit(2);
}

await writeJsonObjectFileAtomic(path, { boot: true });

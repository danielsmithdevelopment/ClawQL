import { updateJsonObject } from "./atomic-json-file.js";

const path = process.argv[2];
const times = Number(process.argv[3] ?? "0");
if (!path || !Number.isFinite(times) || times < 1) {
  console.error("usage: state-update-worker <path> <times>");
  process.exit(2);
}

for (let i = 0; i < times; i++) {
  await updateJsonObject(path, (current) => ({ n: Number(current?.n ?? 0) + 1 }));
}

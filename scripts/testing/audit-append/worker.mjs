/**
 * Loop for a worker process that appends to one audit log. The parent
 * (`run.mjs`) says when to start and stop. Every attempt is printed with
 * `writeSync`, so a SIGKILL cannot take back a line the parent should have seen.
 */
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

/** @param {(id: string) => Promise<unknown>} append */
export async function runAppendWorker(append) {
  const label = process.env.AUDIT_WORKER_LABEL;
  const count = Number(process.env.AUDIT_WORKER_COUNT);
  let stopped = false;
  let go = () => undefined;
  const started = new Promise((resolve) => (go = resolve));
  createInterface({ input: process.stdin })
    .on("line", (line) => (line === "go" ? go() : (stopped = true)))
    .on("close", () => (stopped = true));

  writeSync(1, "ready\n");
  await started;
  for (let i = 0; i < count && !stopped; i += 1) {
    const id = `${label}-${i}`;
    try {
      await append(id);
      writeSync(1, `ok ${id}\n`);
    } catch (cause) {
      const text = cause?.cause?.message ?? cause?.message ?? String(cause);
      writeSync(1, `fail ${id} ${text.replaceAll("\n", " ")}\n`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  process.exit(0);
}

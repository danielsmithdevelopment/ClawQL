/** Loaded into a real gateway before it starts, to register work for its shutdown. */
import { appendFileSync } from "node:fs";
import { onProcessStop } from "clawql-core";

const file = process.env.TEST_STOP_TASKS_FILE;
const note = (line) => appendFileSync(file, `${line}\n`);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.TEST_STOP_TASKS === "queue") {
  // Shaped like the sign-in audit queue: two lists, the one without a valid token last.
  const signIns = Array.from({ length: 20 }, (_, i) => `sign-in-${i}`);
  const invalidTokens = Array.from({ length: 20 }, (_, i) => `invalid-token-${i}`);
  onProcessStop("flush", "test audit queue", async () => {
    for (let next; (next = signIns.shift() ?? invalidTokens.shift());) {
      await pause(5);
      note(next);
    }
  });
  onProcessStop("close", "test database", () => note("closed"));
}
if (process.env.TEST_STOP_TASKS === "stuck") {
  onProcessStop("flush", "stuck queue", () => new Promise(() => {}));
  onProcessStop("close", "test database", () => note("closed"));
}

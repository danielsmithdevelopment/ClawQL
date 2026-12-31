/**
 * An HTTP server that stops like the console. Next starts its own server and leaves the
 * signals to `installConsoleStop` when NEXT_MANUAL_SIG_HANDLE is set, and so does this one.
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { onProcessStop } from "clawql-core";

import { installConsoleStop } from "../src/lib/managed/console-stop";

const file = process.env.TEST_SAVED_FILE!;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

installConsoleStop();

// Shaped like the sign-in audit queue: entries for invalid tokens wait behind the others.
const waiting = [...Array.from({ length: 10 }, (_, i) => `sign-in-${i}`), "invalid-token"];
onProcessStop("flush", "test audit queue", async () => {
  for (const entry of waiting) {
    await pause(5);
    appendFileSync(file, `${entry}\n`);
  }
  if (process.env.TEST_STUCK === "1") await new Promise(() => undefined);
});
onProcessStop("close", "test database", () => appendFileSync(file, "closed\n"));

const server = createServer((req, res) => {
  if (req.url === "/stream") {
    res.setHeader("content-type", "text/event-stream");
    res.write(": open\n\n");
    setInterval(() => res.write(": still open\n\n"), 20).unref();
  } else if (req.url === "/slow") {
    setTimeout(() => res.end("finished"), 1_500);
  } else if (req.url !== "/never") {
    res.end("ok");
  }
});
server.listen(0, "127.0.0.1", () => {
  process.env.PORT = String((server.address() as AddressInfo).port);
  console.log(`listening ${process.env.PORT}`);
});

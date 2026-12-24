#!/usr/bin/env node
/** Fake push service for later stages. Records every request body. */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_PUSH_PORT ?? "28085");

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "push" });
    return;
  }
  const body = await readBody(req);
  await recordFake("push", { method: req.method, path: url.pathname, body });
  json(res, 201, { ok: true });
}).listen(port, "0.0.0.0", () => {
  process.stdout.write(`push fake listening on ${port}\n`);
});

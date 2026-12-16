import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";

const dir = `${evidenceDir}/_staging`;
mkdirSync(dir, { recursive: true });
const logPath = `${dir}/oncall-deliveries.jsonl`;

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    appendFileSync(
      logPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        method: req.method,
        url: req.url,
        body: body.slice(0, 4000),
      })}\n`
    );
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});

server.listen(18087, "127.0.0.1");

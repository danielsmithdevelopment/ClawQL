#!/usr/bin/env node
/**
 * Throwaway document converter for the matrix. The hosted console refuses to
 * parse a PDF in its own process, so it needs a converter to accept one. This
 * returns fixed page text and does not read the file: real conversion is
 * covered by .github/workflows/t44-docling-scans.yml.
 */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_DOCLING_MOCK_PORT ?? "18190");

createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET") {
    send(200, { status: "ok" });
    return;
  }
  req.resume();
  req.on("end", () => {
    if (req.url !== "/v1/convert/file") {
      send(404, { detail: "Not Found" });
      return;
    }
    send(200, {
      status: "success",
      document: { md_content: "Renewal agreement. Converted by the throwaway document converter." },
    });
  });
}).listen(port, "127.0.0.1", () => console.error(`[docling-mock] http://127.0.0.1:${port}`));

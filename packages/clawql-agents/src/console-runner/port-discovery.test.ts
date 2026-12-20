import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { discoverSessionListenPorts, parseProcNetListenTable } from "./port-discovery.js";

describe("session listen-port discovery", () => {
  it("parses loopback listen rows from a proc net table", () => {
    const table = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4242 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0050 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 4243 1 0000000000000000 100 0 0 10 0
`;
    const rows = parseProcNetListenTable(table, false);
    expect(rows).toEqual([{ address: "127.0.0.1", port: 8080, inode: "4242" }]);
  });

  it("lists a loopback server whose cwd is the session workspace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "clawql-ports-"));
    const server = createServer((_req, res) => {
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const previous = process.cwd();
    try {
      process.chdir(workspace);
      const ports = await discoverSessionListenPorts({ workspaceRoot: workspace });
      expect(ports.some((row) => row.port === address.port)).toBe(true);
      expect(ports.find((row) => row.port === address.port)?.url).toBe(
        `http://127.0.0.1:${address.port}/`
      );
    } finally {
      process.chdir(previous);
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});

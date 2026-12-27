import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  decryptWormEntryDetailsEffect,
  isWormEntryEncrypted,
  resetWormOrgCryptoCacheForTests,
} from "./org-crypto.js";
import { MemoryBackend } from "./storage/memory.js";
import { S3Backend } from "./storage/s3.js";
import { createWORMAuditTrailEffect } from "./trail.js";

async function startVaultStub() {
  const token = "worm-vault-token";
  const store = new Map<string, { version: number; data: Record<string, unknown> }>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const url = req.url ?? "";
    const dataMatch = /^\/v1\/secret\/data\/(.+)$/.exec(url);
    const metaMatch = /^\/v1\/secret\/metadata\/(.+)$/.exec(url);
    if (metaMatch && req.method === "DELETE") {
      store.delete(metaMatch[1]!);
      res.writeHead(204);
      res.end();
      return;
    }
    if (dataMatch) {
      const key = dataMatch[1]!;
      if (req.method === "GET") {
        const rec = store.get(key);
        if (!rec) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { data: rec.data, metadata: { version: rec.version } } }));
        return;
      }
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            options?: { cas?: number };
            data?: Record<string, unknown>;
          };
          const cur = store.get(key)?.version ?? 0;
          if (body.options?.cas !== undefined && body.options.cas !== cur) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ errors: ["check-and-set mismatch"] }));
            return;
          }
          store.set(key, { version: cur + 1, data: body.data ?? {} });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: cur + 1 } }));
        });
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return {
    addr: `http://127.0.0.1:${addr.port}`,
    token,
    destroyKey: (orgId: string) =>
      store.delete(`clawql/orgs/${encodeURIComponent(orgId)}/audit-key`),
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}

describe("clawql-audit per-org crypto-shredding (T35-5)", () => {
  afterEach(() => {
    resetWormOrgCryptoCacheForTests();
  });

  it("encrypts sensitive metadata in worm_entries and S3 WORM objects, verifies after key destroy, and detects tamper", async () => {
    const vault = await startVaultStub();
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    const s3Bodies: string[] = [];
    const s3 = new S3Backend({
      bucket: "test-worm-bucket",
      client: {
        send: async (cmd: unknown) => {
          const input = (cmd as { input?: { Body?: string } }).input;
          if (typeof input?.Body === "string") s3Bodies.push(input.Body);
          return {};
        },
      },
    });
    const local = new MemoryBackend();

    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote: s3,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env },
        })
      );

      const entry = await Effect.runPromise(
        trail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: "sess_1",
          metadata: {
            orgId: "org_worm_crypto",
            source: "mcp",
            toolName: "docs.read",
            actor: "Elena Vance",
            email: "elena.vance@acmecorp.example",
            filename: "Board-Compensation-2026.pdf",
            detail: "Sensitive free text for Elena",
          },
        })
      );

      expect(isWormEntryEncrypted(entry)).toBe(true);
      const localJson = JSON.stringify(entry);
      const s3Json = s3Bodies.join("\n");
      for (const needle of [
        "Elena Vance",
        "elena.vance@acmecorp.example",
        "Board-Compensation-2026.pdf",
        "Sensitive free text",
      ]) {
        expect(localJson).not.toContain(needle);
        expect(s3Json).not.toContain(needle);
      }

      // Readable while key exists.
      const dec = await Effect.runPromise(decryptWormEntryDetailsEffect(entry, env));
      expect(dec?.email).toBe("elena.vance@acmecorp.example");
      expect(dec?.filename).toBe("Board-Compensation-2026.pdf");

      // Destroy Vault key -> unreadable, yet hash chain STILL verifies!
      vault.destroyKey("org_worm_crypto");
      resetWormOrgCryptoCacheForTests();
      const decAfter = await Effect.runPromise(decryptWormEntryDetailsEffect(entry, env));
      expect(decAfter).toBeNull();

      const verified = await Effect.runPromise(trail.verify());
      expect(verified.valid).toBe(true);

      // Tampering with encryptedDetails breaks chain verification!
      const tampered = {
        ...entry,
        metadata: {
          ...entry.metadata,
          encryptedDetails: {
            ...(entry.metadata?.encryptedDetails as Record<string, unknown>),
            ciphertext: "dGFtcGVyZWQ=",
          },
        },
      };
      const tamperCheck = await Effect.runPromise(trail.verify([tampered]));
      expect(tamperCheck.valid).toBe(false);
    } finally {
      await vault.close();
    }
  });
});

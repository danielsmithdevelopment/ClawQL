/**
 * D6a — wire-level regulated refusals over MCP gRPC (G0–G5).
 * Spawns `dist/server-http.js` with ENABLE_GRPC=1 + TLS (except G0).
 * @see docs/security/dynamic-pass-d6-wire-surfaces.md Part A
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { SignJWT } from "jose";
import { existsSync } from "node:fs";

import {
  SERVER_HTTP_JS,
  assertPortClosed,
  createObjectLockBucket,
  makeWorkDir,
  mintOidcMaterial,
  pickFreePort,
  regulatedBaseEnv,
  s3Client,
  s3FromEnv,
  spawnServer,
  startRequestSink,
  writePatchPetstore,
  type MintedOidc,
  type SpawnedServer,
} from "./regulated-wire-harness.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TLS_DIR = join(ROOT, "packages/mcp-grpc-transport/test-fixtures/tls");
const PROTO_ROOT = join(ROOT, "packages/mcp-grpc-transport/proto");
const WIRE_REQUIRED = process.env.CLAWQL_WIRE_REQUIRED === "1";

function requirePrereqs(): void {
  if (!existsSync(SERVER_HTTP_JS)) {
    if (WIRE_REQUIRED) throw new Error(`missing ${SERVER_HTTP_JS} — run npm run build`);
    return;
  }
  if (!s3FromEnv()) {
    if (WIRE_REQUIRED) throw new Error("CLAWQL_WORM_S3_ENDPOINT required");
  }
}

function grpcSslCreds(): grpc.ChannelCredentials {
  const root = readFileSync(join(TLS_DIR, "server.crt"));
  return grpc.credentials.createSsl(root);
}

function toLocalhost(address: string): string {
  return address.replace(/^127\.0\.0\.1:/, "localhost:");
}

async function waitGrpcListening(
  srv: SpawnedServer,
  grpcPort: number,
  timeoutMs = 60_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (srv.child.exitCode !== null) {
      throw new Error(
        `server exited before gRPC listen (code=${srv.child.exitCode})\nstderr:\n${srv.stderr}`
      );
    }
    if (/gRPC listening on/i.test(srv.stderr) || /gRPC listening on/i.test(srv.stdout)) {
      return;
    }
    // Also try health — TLS with insecure client fails; look for port bind via log only.
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `gRPC did not become ready on ${grpcPort} within ${timeoutMs}ms\nstderr:\n${srv.stderr}`
  );
}

type SessionClient = {
  session: (md?: grpc.Metadata) => grpc.ClientDuplexStream<{ line?: string }, { line?: string }>;
  close: () => void;
};

function openSessionClient(address: string): SessionClient {
  const def = protoLoader.loadSync([join(PROTO_ROOT, "mcp/transport/v1/mcp.proto")], {
    includeDirs: [PROTO_ROOT],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(def) as {
    mcp: { transport: { v1: { Mcp: grpc.ServiceClientConstructor } } };
  };
  const Client = pkg.mcp.transport.v1.Mcp;
  const mcpClient = new Client(toLocalhost(address), grpcSslCreds());
  return {
    session: (md) => mcpClient.session(md ?? new grpc.Metadata()),
    close: () => mcpClient.close(),
  };
}

async function sessionRpc(
  call: grpc.ClientDuplexStream<{ line?: string }, { line?: string }>,
  body: Record<string, unknown>,
  timeoutMs = 20_000
): Promise<Record<string, unknown>> {
  const id = body.id;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`session rpc timeout id=${id}`)), timeoutMs);
    const onData = (msg: { line?: string }) => {
      try {
        if (!msg?.line) return;
        const j = JSON.parse(msg.line) as Record<string, unknown>;
        if (j.id === id) {
          clearTimeout(t);
          call.off("data", onData);
          resolve(j);
        }
      } catch (e) {
        clearTimeout(t);
        call.off("data", onData);
        reject(e);
      }
    };
    call.on("data", onData);
    call.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    call.write({ line: JSON.stringify(body) });
  });
}

function toolResultText(rpcBody: Record<string, unknown>): string {
  const result = rpcBody.result as
    { content?: Array<{ type?: string; text?: string }> } | undefined;
  const texts = (result?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string);
  return texts.join("\n");
}

describe("regulated gRPC wire (D6a G0–G5)", () => {
  requirePrereqs();
  const s3 = s3FromEnv();
  const canRun = existsSync(SERVER_HTTP_JS) && Boolean(s3);

  describe.skipIf(!canRun)("G0 boot refuse without TLS", () => {
    it("G0) regulated + ENABLE_GRPC without GRPC_TLS_* refuses boot", async () => {
      const home = await makeWorkDir("clawql-grpc-g0-");
      const oidc = await mintOidcMaterial(home);
      const apiSink = await startRequestSink();
      const bucket = `clawql-grpc-g0-${Date.now()}`;
      await createObjectLockBucket(s3Client(s3!), bucket);
      const specPath = await writePatchPetstore(home, apiSink.baseUrl);
      const port = await pickFreePort();
      const grpcPort = await pickFreePort();
      const env = regulatedBaseEnv({
        home,
        oidc,
        s3: s3!,
        bucket,
        specPath,
        extra: {
          ENABLE_GRPC: "1",
          ENABLE_GRPC_REFLECTION: "0",
          GRPC_BIND: "127.0.0.1",
          GRPC_PORT: String(grpcPort),
          PORT: String(port),
          CLAWQL_OPENAI_BASE_URL: apiSink.baseUrl,
        },
      });
      delete env.GRPC_TLS_CERT_PATH;
      delete env.GRPC_TLS_KEY_PATH;
      delete env.GRPC_ALLOW_INSECURE;

      const srv = await spawnServer(env);
      const code = await srv.waitExit(45_000);
      expect(code, `stderr:\n${srv.stderr}`).not.toBe(0);
      expect(srv.stderr).toMatch(/regulated.*gRPC TLS|requires gRPC TLS/i);
      await assertPortClosed(grpcPort);
      await apiSink.close();
    }, 90_000);
  });

  describe.skipIf(!canRun)("G1–G5 against TLS gRPC host", () => {
    let home: string;
    let oidc: MintedOidc;
    let srv: SpawnedServer;
    let apiSink: Awaited<ReturnType<typeof startRequestSink>>;
    let grpcPort: number;
    let grpcAddress: string;
    let auditPort: number;
    let auditKey: string;
    let agentToken: string;
    const tenantT = "tenant-g4-t";
    const subjectS = "subject-g4-s";

    beforeAll(async () => {
      home = await makeWorkDir("clawql-grpc-wire-");
      oidc = await mintOidcMaterial(home);
      apiSink = await startRequestSink();
      const bucket = `clawql-grpc-wire-${Date.now()}`;
      await createObjectLockBucket(s3Client(s3!), bucket);
      const specPath = await writePatchPetstore(home, apiSink.baseUrl);
      grpcPort = await pickFreePort();
      auditPort = await pickFreePort();
      auditKey = `grpc-wire-audit-${Date.now()}`;
      const env = regulatedBaseEnv({
        home,
        oidc,
        s3: s3!,
        bucket,
        specPath,
        wormHttpPort: auditPort,
        auditApiKey: auditKey,
        extra: {
          ENABLE_GRPC: "1",
          ENABLE_GRPC_REFLECTION: "0",
          GRPC_BIND: "127.0.0.1",
          GRPC_PORT: String(grpcPort),
          GRPC_TLS_CERT_PATH: join(TLS_DIR, "server.crt"),
          GRPC_TLS_KEY_PATH: join(TLS_DIR, "server.key"),
          CLAWQL_OPENAI_BASE_URL: apiSink.baseUrl,
        },
      });
      srv = await spawnServer(env);
      await srv.waitListening(90_000);
      await waitGrpcListening(srv, grpcPort);
      grpcAddress = `127.0.0.1:${grpcPort}`;
      agentToken = await oidc.mint({
        scope: ["execute", "search", "memory", "sources_propose", "patchItem", "resume", "core"],
        atr: {
          sub: subjectS,
          role: "operator",
          scope: ["execute", "search", "memory", "sources_propose", "patchItem", "resume", "core"],
          tenantId: tenantT,
        },
        sub: subjectS,
      });
    }, 180_000);

    afterAll(async () => {
      await srv?.kill();
      await apiSink?.close();
    });

    it("G1) CallTool without auth → UNAUTHENTICATED; process stays up", async () => {
      const { callToolServerStreamingGrpc } = await import("mcp-grpc-transport");
      const before = process.listenerCount("unhandledRejection");
      let unhandled = 0;
      const onUnhandled = () => {
        unhandled += 1;
      };
      process.on("unhandledRejection", onUnhandled);
      const sinkBefore = apiSink.requests.length;
      try {
        await expect(
          callToolServerStreamingGrpc({
            address: toLocalhost(grpcAddress),
            credentials: grpcSslCreds(),
            toolName: "execute",
            arguments: { operationId: "patchItem", args: { id: "g1" } },
          })
        ).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
        await new Promise((r) => setTimeout(r, 50));
        expect(unhandled).toBe(0);
        expect(process.listenerCount("unhandledRejection")).toBeGreaterThanOrEqual(before);
        expect(apiSink.requests.length).toBe(sinkBefore);
        expect(srv.child.exitCode).toBeNull();
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    }, 60_000);

    it("G2) CallTool with wrong aud / expired / bad signature → UNAUTHENTICATED", async () => {
      const { callToolServerStreamingGrpc } = await import("mcp-grpc-transport");
      const sinkBefore = apiSink.requests.length;

      const wrongAud = await new SignJWT({
        atr: { sub: "x", role: "operator", scope: ["execute"] },
      })
        .setProtectedHeader({ alg: oidc.alg })
        .setSubject("x")
        .setIssuer(oidc.issuer)
        .setAudience("wrong-audience")
        .setIssuedAt()
        .setExpirationTime("2h")
        .sign(oidc.privateKey);

      const expired = await oidc.mint({ scope: ["execute"], exp: "0s" });
      await new Promise((r) => setTimeout(r, 1100));

      // Mint into a separate dir — forceGenerateKey writes oidc-public.pem; using
      // the server home would overwrite the verify key (HTTP D1 already avoids this).
      const badKey = await mintOidcMaterial(await makeWorkDir("clawql-grpc-badkey-"), {
        forceGenerateKey: true,
        alg: oidc.alg,
        issuer: oidc.issuer,
        audience: oidc.audience,
      });
      const badSig = await badKey.mint({ scope: ["execute"] });

      for (const token of [wrongAud, expired, badSig]) {
        await expect(
          callToolServerStreamingGrpc({
            address: toLocalhost(grpcAddress),
            credentials: grpcSslCreds(),
            authorization: token,
            toolName: "execute",
            arguments: { operationId: "patchItem", args: { id: "g2" } },
          })
        ).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
      }
      expect(apiSink.requests.length).toBe(sinkBefore);
    }, 90_000);

    it("G3) token without execute scope → out-of-scope; sink not hit", async () => {
      const { callToolServerStreamingGrpc, lastNonEmptyCallToolText } =
        await import("mcp-grpc-transport");
      const sinkBefore = apiSink.requests.length;
      const scoped = await oidc.mint({
        scope: ["search", "memory"],
        atr: { sub: "scoped", role: "operator", scope: ["search", "memory"], tenantId: tenantT },
        sub: "scoped",
      });
      const msgs = await callToolServerStreamingGrpc({
        address: toLocalhost(grpcAddress),
        credentials: grpcSslCreds(),
        authorization: scoped,
        toolName: "execute",
        arguments: { operationId: "patchItem", args: { id: "g3" } },
      });
      const text = lastNonEmptyCallToolText(msgs);
      // Match D1 row 6 — specific ATR refuse, not bare "denied"/"forbidden".
      expect(text).toMatch(/outside session ATR scope|empty ATR scope/i);
      expect(text).not.toMatch(/mandate_required/);
      expect(apiSink.requests.length).toBe(sinkBefore);
    }, 60_000);

    it("G4) Session message N>1 park carries token tenant + subject", async () => {
      const client = openSessionClient(grpcAddress);
      const md = new grpc.Metadata();
      md.set("authorization", `Bearer ${agentToken}`);
      const call = client.session(md);
      try {
        const init = await sessionRpc(call, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "d6a-g4", version: "0.0.0" },
          },
        });
        expect(init.error).toBeUndefined();
        call.write({
          line: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });

        // Message N>1: park HIGH-risk execute after initialize.
        const park = await sessionRpc(call, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "execute",
            arguments: { operationId: "patchItem", args: { id: "g4-park" } },
          },
        });
        const parkText = toolResultText(park);
        expect(parkText, parkText).not.toMatch(/CAPABILITY_WRITE_INTERCEPTED/i);
        const parkJson = JSON.parse(parkText) as {
          status?: string;
          executionId?: string;
        };
        expect(parkJson.status).toBe("mandate_required");
        expect(parkJson.executionId).toMatch(/^pex_/);

        const { loadPendingExecution } = await import("clawql-api");
        const pending = await loadPendingExecution(parkJson.executionId!, home, tenantT);
        expect(pending?.status).toBe("pending");

        const auditRes = await fetch(`http://127.0.0.1:${auditPort}/entries`, {
          headers: { authorization: `ApiKey ${auditKey}` },
        });
        expect(auditRes.ok).toBe(true);
        const auditBody = (await auditRes.json()) as {
          entries?: Array<{
            type?: string;
            metadata?: Record<string, unknown>;
            sessionId?: string;
          }>;
        };
        const flat = auditBody.entries ?? [];
        const decision = flat.find(
          (e) =>
            e.type === "HUMAN_DECISION_REQUESTED" &&
            e.metadata?.executionId === parkJson.executionId
        );
        expect(decision, "HUMAN_DECISION_REQUESTED for park").toBeTruthy();
        expect(decision?.metadata?.tenantId).toBe(tenantT);
        expect(decision?.metadata?.sub).toBe(subjectS);
        expect(String(decision?.sessionId ?? "")).toContain(tenantT);
      } finally {
        call.end();
        client.close();
      }
    }, 90_000);

    it("G5) Session resume approve via MCP refused; still pending; no HUMAN_APPROVAL", async () => {
      const client = openSessionClient(grpcAddress);
      const md = new grpc.Metadata();
      md.set("authorization", `Bearer ${agentToken}`);
      const call = client.session(md);
      try {
        await sessionRpc(call, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "d6a-g5", version: "0.0.0" },
          },
        });
        call.write({
          line: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });

        const park = await sessionRpc(call, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "execute",
            arguments: { operationId: "patchItem", args: { id: "g5-park" } },
          },
        });
        const parkJson = JSON.parse(toolResultText(park)) as {
          status?: string;
          executionId?: string;
        };
        expect(parkJson.status).toBe("mandate_required");
        const executionId = parkJson.executionId!;

        const resume = await sessionRpc(call, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "resume",
            arguments: { executionId, decision: "approve" },
          },
        });
        const resumeText = toolResultText(resume);
        const resumeJson = JSON.parse(resumeText) as { ok?: boolean; error?: string };
        expect(resumeJson.ok).toBe(false);
        expect(resumeJson.error ?? resumeText).toMatch(/decline-only|cannot self-approve/i);

        const { loadPendingExecution } = await import("clawql-api");
        const still = await loadPendingExecution(executionId, home, tenantT);
        expect(still?.status).toBe("pending");

        const auditRes = await fetch(`http://127.0.0.1:${auditPort}/entries`, {
          headers: { authorization: `ApiKey ${auditKey}` },
        });
        const auditBody = (await auditRes.json()) as { entries?: Array<{ type?: string }> };
        const flat = auditBody.entries ?? [];
        expect(flat.some((e) => e.type === "HUMAN_APPROVAL")).toBe(false);
      } finally {
        call.end();
        client.close();
      }
    }, 90_000);
  });
});

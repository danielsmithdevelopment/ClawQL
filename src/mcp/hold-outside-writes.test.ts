import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decidePendingExecution,
  executeClawqlOperation,
  loadPendingExecution,
  resetSpecCache,
} from "clawql-api";
import { runWithMcpRequestContext } from "clawql-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureClawqlApi, resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { handleClawqlExecuteToolInput } from "./tools.js";

const COMPANY_A = "org_hold_a";
const COMPANY_B = "org_hold_b";

let home: string;
let service: Server;
let received: string[];

type Answer = { status?: string; executionId?: string; ok?: boolean; name?: string };

const answer = (content: readonly { readonly text: string }[]) =>
  JSON.parse(content[0]!.text) as Answer;

/** What an agent sends, in the session of `company`. */
const agentWrites = (company: string | undefined, extra: Record<string, unknown> = {}) =>
  runWithMcpRequestContext(
    { sessionId: "session-1", ...(company ? { tenantId: company, orgId: company } : {}) },
    async () =>
      answer(
        (
          await handleClawqlExecuteToolInput({
            operationId: "createItem",
            args: { name: "first" },
            ...extra,
          })
        ).content
      )
  );

/** The same call as it looks on a busy gateway, where the request context is lost on the way. */
const executeWithoutContext = async (company: string, approvedExecutionId?: string) =>
  answer(
    await executeClawqlOperation({
      operationId: "createItem",
      args: { name: "first" },
      tenantId: company,
      approvedExecutionId,
    })
  );

const held = (id: string, company: string) => loadPendingExecution(id, undefined, company);

beforeEach(async () => {
  received = [];
  service = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push(`${req.method} ${req.url} ${body}`);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, name: "first" }));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  home = await mkdtemp(join(tmpdir(), "hold-outside-writes-"));
  const spec = join(home, "openapi.json");
  await writeFile(
    spec,
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Items", version: "1" },
      servers: [{ url: `http://127.0.0.1:${(service.address() as AddressInfo).port}` }],
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" } } },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    })
  );
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_SPEC_PATH", spec);
  vi.stubEnv("CLAWQL_CATALOG_SQLITE", "0");
  vi.stubEnv("CLAWQL_MANAGED_MULTI_TENANT", "1");
  vi.stubEnv("CLAWQL_OPERATION_RISK_ENFORCE", "1");
  vi.stubEnv("CLAWQL_PENDING_STORE", "sqlite");
  vi.stubEnv("CLAWQL_WORM_ENABLED", "0");
  resetSpecCache();
  await ensureClawqlApi();
});

afterEach(async () => {
  resetClawqlApiForTests();
  vi.unstubAllEnvs();
  resetSpecCache();
  await new Promise((resolve) => service.close(resolve));
  await rm(home, { recursive: true, force: true });
});

describe("an outside write on the hosted gateway", () => {
  it("is held for its company when the request context is lost, and sends nothing", async () => {
    const result = await executeWithoutContext(COMPANY_A);

    expect(result.status).toBe("mandate_required");
    expect(received).toEqual([]);
    const record = await held(result.executionId!, COMPANY_A);
    expect(record).toMatchObject({
      status: "pending",
      orgId: COMPANY_A,
      operationId: "createItem",
      args: { name: "first" },
    });
    expect(await held(result.executionId!, COMPANY_B)).toBeNull();
  });

  it("takes the company from the session and not from the agent", async () => {
    const result = await agentWrites(COMPANY_A, { tenantId: COMPANY_B, orgId: COMPANY_B });

    expect(await held(result.executionId!, COMPANY_A)).not.toBeNull();
    expect(await held(result.executionId!, COMPANY_B)).toBeNull();
  });

  it("is refused when the session has no company", async () => {
    await expect(agentWrites(undefined)).rejects.toThrow(/org_id is required/);
    expect(received).toEqual([]);
  });

  it("runs once after approval, for its own company only", async () => {
    const { executionId } = await agentWrites(COMPANY_A);
    await decidePendingExecution(executionId!, "approve", {
      orgId: COMPANY_A,
      approvedBy: { kind: "operator", id: "approver" },
    });

    expect((await executeWithoutContext(COMPANY_B, executionId!)).ok).toBe(false);
    expect(received).toEqual([]);

    expect(await executeWithoutContext(COMPANY_A, executionId!)).toMatchObject({ name: "first" });
    expect((await executeWithoutContext(COMPANY_A, executionId!)).ok).toBe(false);

    expect(received).toEqual(['POST /items {"name":"first"}']);
    expect((await held(executionId!, COMPANY_A))?.status).toBe("completed");
  });

  it("does not run after it was declined", async () => {
    const { executionId } = await agentWrites(COMPANY_A);
    await decidePendingExecution(executionId!, "decline", {
      orgId: COMPANY_A,
      approvedBy: { kind: "operator", id: "approver" },
    });

    expect((await executeWithoutContext(COMPANY_A, executionId!)).status).toBe("declined");
    expect(received).toEqual([]);
  });
});

describe("an outside write that an agent sends again", () => {
  /** The same agent, in a new MCP session each time. */
  const asKey = (keyId: string, sessionId: string) =>
    runWithMcpRequestContext(
      { sessionId, keyId, sub: "person", tenantId: COMPANY_A, orgId: COMPANY_A },
      async () => {
        const args = { operationId: "createItem", args: { name: "first" } };
        return answer((await handleClawqlExecuteToolInput(args)).content);
      }
    );
  const decline = (id: string, blockSession: boolean) =>
    decidePendingExecution(id, "decline", {
      orgId: COMPANY_A,
      approvedBy: { kind: "operator", id: "approver" },
      blockSession,
    });

  it("is the same request until someone decides, and is declined once", async () => {
    const first = await asKey("k1", "s1");
    expect((await asKey("k1", "s2")).executionId).toBe(first.executionId);
    await decline(first.executionId!, false);

    expect((await asKey("k1", "s3")).status).toBe("declined");
    const again = await asKey("k1", "s3");
    expect(again.status).toBe("mandate_required");
    expect(again.executionId).not.toBe(first.executionId);
    expect(received).toEqual([]);
  });

  it("stays blocked for that key, and only for that key", async () => {
    const first = await asKey("k1", "s1");
    await decline(first.executionId!, true);

    expect((await asKey("k1", "s2")).status).toBe("blocked");
    expect((await asKey("k1", "s2")).status).toBe("blocked");
    expect((await asKey("k2", "s2")).status).toBe("mandate_required");
    expect(received).toEqual([]);
  });
});

describe("an outside write on a self-hosted gateway", () => {
  it("is still held without a company, where `clawql resume` finds it", async () => {
    vi.stubEnv("CLAWQL_MANAGED_MULTI_TENANT", "");

    const { executionId } = await agentWrites(undefined);

    expect((await loadPendingExecution(executionId!))?.status).toBe("pending");
  });
});

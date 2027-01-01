import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecuteService,
  decidePendingExecution,
  executeClawqlOperation,
  loadPendingExecution,
  parkMandateExecute,
  redriveOutcomeUnknownWithKey,
  resetSpecCache,
  resumeClawqlExecution,
  tryConsumeApprovedMandate,
} from "clawql-api";
import { appendProcessWormEffect, getProcessWormService } from "clawql-audit";
import { encryptConnectionSecret, setConnectionSecretsEnvLookup } from "clawql-auth";
import { runWithMcpRequestContext, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureClawqlApi,
  getClawqlApi,
  resetClawqlApiForTests,
} from "../composition/clawql-api-adapters.js";
import { disposeProcessWormHost } from "../composition/process-worm-host.js";
import {
  invalidateOrgConnectionSecretsCache,
  prefetchOrgConnectionSecrets,
  registerOrgConnectionSecretsEnvLookup,
} from "../provider-vault/org-connection-secrets.js";
import { handleClawqlExecuteToolInput } from "./tools.js";

const COMPANY_A = "org_hold_a";
const COMPANY_B = "org_hold_b";
const PROVIDER_KEY = {
  [COMPANY_A]: "ghp_hold_company_a_AAAA",
  [COMPANY_B]: "ghp_hold_company_b_BBBB",
} as const;
const SECRETS_KEY = "a".repeat(64);

async function saveGithubKey(company: string, secret: string): Promise<void> {
  const orgHome = join(home, "orgs", company);
  const accountId = `acc_${company}`;
  await mkdir(join(orgHome, "Connections"), { recursive: true });
  await mkdir(join(orgHome, "vault"), { recursive: true });
  await writeJsonObjectFileAtomic(join(orgHome, "Connections", "accounts.json"), {
    version: 1,
    accounts: [
      {
        id: accountId,
        connectionId: "github",
        providerId: "github",
        ownership: "org",
        status: "connected",
        authMethod: "api_key",
        vaultProperty: "githubToken",
        lastFour: secret.slice(-4),
      },
    ],
  });
  await writeJsonObjectFileAtomic(join(orgHome, "vault", "connection-secrets.json"), {
    version: 1,
    secrets: {
      [accountId]: encryptConnectionSecret(
        secret,
        { CLAWQL_CONNECTION_SECRETS_KEY: SECRETS_KEY, NODE_ENV: "test" },
        { orgId: company, accountId }
      ),
    },
  });
  await writeJsonObjectFileAtomic(join(orgHome, "Connections", "registry.json"), {
    version: 1,
    providers: ["github"],
  });
}

let home: string;
let service: Server;
let received: string[];
let writes: { key: string | undefined; name: string; authorization: string | undefined }[];

type Answer = { status?: string; executionId?: string; ok?: boolean; name?: string };

const answer = (content: readonly { readonly text: string }[]) =>
  JSON.parse(content[0]!.text) as Answer;

/** What an agent sends, in the session of `company`. */
const agentWrites = (
  company: string | undefined,
  extra: Record<string, unknown> = {},
  name = "first"
) =>
  runWithMcpRequestContext(
    {
      sessionId: "session-1",
      sub: "person-a",
      ...(company ? { tenantId: company, orgId: company } : {}),
    },
    async () =>
      answer(
        (
          await handleClawqlExecuteToolInput({
            operationId: "createItem",
            args: { name },
            ...extra,
          })
        ).content
      )
  );

const asCompany = <T>(company: string, run: () => Promise<T>): Promise<T> =>
  runWithMcpRequestContext({ sessionId: "session-1", tenantId: company, orgId: company }, run);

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

/**
 * The audit log of the hosted gateway is in Postgres, so requests wait for each other there. A
 * request that waited goes on in the context of the one before it.
 */
const auditLogWithWaiting = () => {
  const log = getProcessWormService()!;
  const append = log.append.bind(log);
  vi.spyOn(log, "append").mockImplementation((...entry) =>
    Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1))).pipe(
      Effect.andThen(append(...entry))
    )
  );
};

const held = (id: string, company: string) => loadPendingExecution(id, undefined, company);

beforeEach(async () => {
  received = [];
  writes = [];
  service = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push(`${req.method} ${req.url} ${body}`);
      const parsed = JSON.parse(body || "{}") as { name?: string };
      writes.push({
        key:
          typeof req.headers["idempotency-key"] === "string"
            ? req.headers["idempotency-key"]
            : undefined,
        name: String(parsed.name ?? ""),
        authorization:
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, name: parsed.name ?? "first" }));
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
  vi.stubEnv("CLAWQL_WORM_ENABLED", "1");
  vi.stubEnv("CLAWQL_PROVIDER", "github");
  vi.stubEnv("CLAWQL_CONNECTION_SECRETS_KEY", SECRETS_KEY);
  resetSpecCache();
  await ensureClawqlApi();
  invalidateOrgConnectionSecretsCache();
  registerOrgConnectionSecretsEnvLookup();
  for (const company of [COMPANY_A, COMPANY_B]) {
    await saveGithubKey(company, PROVIDER_KEY[company]);
    await prefetchOrgConnectionSecrets(company);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  invalidateOrgConnectionSecretsCache();
  setConnectionSecretsEnvLookup(undefined);
  await disposeProcessWormHost();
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

  it("keeps the person who asked on the held write", async () => {
    const result = await agentWrites(COMPANY_A);
    expect(result.status).toBe("mandate_required");
    const requested = (await Effect.runPromise(getProcessWormService()!.query({}))).find(
      (entry) =>
        entry.type === "HUMAN_DECISION_REQUESTED" &&
        entry.metadata?.executionId === result.executionId
    );
    expect(requested?.metadata?.orgId).toBe(COMPANY_A);
    expect(requested?.metadata?.actor).toBe("person-a");
  });

  it("does not file an entry with no company in the company whose request is current", async () => {
    await runWithMcpRequestContext(
      { sessionId: "session-b", tenantId: COMPANY_B, orgId: COMPANY_B, sub: "person-b" },
      () =>
        Effect.runPromise(
          appendProcessWormEffect({
            type: "HUMAN_DECISION_REQUESTED",
            timestamp: new Date().toISOString(),
            sessionId: "session-b",
            metadata: { source: "test", correlationId: "entry-with-no-company" },
          })
        )
    );
    const entries = await Effect.runPromise(getProcessWormService()!.query({}));
    const orphan = entries.find(
      (entry) => entry.metadata?.correlationId === "entry-with-no-company"
    );
    expect(orphan).toBeTruthy();
    expect(orphan?.metadata?.orgId).not.toBe(COMPANY_B);
    expect(
      entries.filter(
        (entry) =>
          entry.metadata?.orgId === COMPANY_B &&
          entry.metadata?.correlationId === "entry-with-no-company"
      )
    ).toEqual([]);
  });

  it("holds a call that names its company only on the current request", async () => {
    const result = await runWithMcpRequestContext(
      { tenantId: COMPANY_A, orgId: COMPANY_A },
      async () =>
        answer(
          await executeClawqlOperation({
            operationId: "createItem",
            args: { name: "first" },
          })
        )
    );

    expect(result.status).toBe("mandate_required");
    expect(received).toEqual([]);
    expect((await held(result.executionId!, COMPANY_A))?.orgId).toBe(COMPANY_A);
    expect(await held(result.executionId!, COMPANY_B)).toBeNull();
  });

  it("takes the company from the session and not from the agent", async () => {
    const result = await agentWrites(COMPANY_A, { tenantId: COMPANY_B, orgId: COMPANY_B });

    expect(await held(result.executionId!, COMPANY_A)).not.toBeNull();
    expect(await held(result.executionId!, COMPANY_B)).toBeNull();
  });

  it("is held for its own company when two companies call at the same moment", async () => {
    auditLogWithWaiting();
    const calls = Array.from({ length: 60 }, (_, i) => (i % 2 ? COMPANY_B : COMPANY_A));

    const results = await Promise.all(
      calls.map((company) => agentWrites(company).catch((error: Error) => error.message))
    );

    expect(received).toEqual([]);
    expect(results.filter((result) => typeof result === "string")).toEqual([]);
    for (const [i, result] of (results as Answer[]).entries()) {
      const other = calls[i] === COMPANY_A ? COMPANY_B : COMPANY_A;
      expect(result.status).toBe("mandate_required");
      expect(JSON.stringify(result)).not.toContain(other);
      expect((await held(result.executionId!, calls[i]!))?.orgId).toBe(calls[i]);
      expect(await held(result.executionId!, other)).toBeNull();
    }
  });

  it("runs once for each company when both use an approval at the same moment", async () => {
    auditLogWithWaiting();
    const calls = Array.from({ length: 20 }, (_, i) => (i % 2 ? COMPANY_B : COMPANY_A));
    const ids: string[] = [];
    for (const company of calls) {
      const { executionId } = await agentWrites(company);
      await decidePendingExecution(executionId!, "approve", {
        orgId: company,
        approvedBy: { kind: "operator", id: "approver" },
      });
      ids.push(executionId!);
    }

    const results = await Promise.all(
      calls.map((company, i) => {
        const requestContext = { sessionId: "session-1", tenantId: company, orgId: company };
        return runWithMcpRequestContext(requestContext, () =>
          getClawqlApi().run(
            Effect.gen(function* () {
              const execute = yield* ExecuteService;
              const { content } = yield* execute.execute({
                operationId: "createItem",
                args: { name: "first" },
                approvedExecutionId: ids[i],
                tenantId: company,
                requestContext,
              });
              return answer(content);
            })
          )
        );
      })
    );

    expect(results.map((result) => result.name)).toEqual(calls.map(() => "first"));
    expect(received).toHaveLength(calls.length);
    for (const [i, id] of ids.entries()) {
      expect((await held(id, calls[i]!))?.status).toBe("completed");
    }
  });

  it("approves each company's held write with that company's key while the audit log is slow", async () => {
    const companies = [COMPANY_A, COMPANY_B];
    const ids: string[] = [];
    for (const company of companies) {
      const heldWrite = await agentWrites(company, {}, company);
      expect(heldWrite.status).toBe("mandate_required");
      ids.push(heldWrite.executionId!);
    }
    writes = [];
    auditLogWithWaiting();

    const answers = await Promise.all(
      companies.map((company, i) =>
        asCompany(company, () =>
          resumeClawqlExecution({
            executionId: ids[i]!,
            decision: "approve",
            channel: "console",
            approvedBy: { kind: "operator", id: "approver" },
          })
        ).then((content) => answer(content))
      )
    );

    expect(answers.filter((item) => item.ok === false)).toEqual([]);
    expect(writes).toHaveLength(2);
    expect(writes.map((write) => write.name).sort()).toEqual([...companies].sort());
    for (const [i, company] of companies.entries()) {
      const write = writes.find((item) => item.name === company);
      expect(write?.key).toBe(`clawql-mandate:${ids[i]}`);
      expect(write?.authorization).toBe(`Bearer ${PROVIDER_KEY[company]}`);
    }
  });

  it("retries each company's unknown write with that company's key while the audit log is slow", async () => {
    const companies = [COMPANY_A, COMPANY_B];
    const ids: string[] = [];
    for (const company of companies) {
      const parked = await asCompany(company, () =>
        parkMandateExecute({
          operationId: "createItem",
          args: { name: company },
          risk: { level: "MEDIUM", policy: "mandate", source: "spec-default", reason: "HTTP POST" },
          orgId: company,
          idempotencyCapable: true,
        })
      );
      await decidePendingExecution(parked.executionId, "approve", {
        orgId: company,
        approvedBy: { kind: "operator", id: "approver" },
      });
      const consumed = await tryConsumeApprovedMandate({
        executionId: parked.executionId,
        argsHash: parked.argsHash,
        orgId: company,
      });
      expect(consumed?.status).toBe("outcome_unknown");
      ids.push(parked.executionId);
    }
    writes = [];
    auditLogWithWaiting();

    const results = await Promise.all(
      companies.map((company, i) =>
        asCompany(company, () => redriveOutcomeUnknownWithKey(ids[i]!)).then(
          (record) => record.status,
          (error: Error) => error.message
        )
      )
    );

    expect(results.filter((status) => status !== "completed")).toEqual([]);
    expect(writes).toHaveLength(2);
    expect(writes.map((write) => write.name).sort()).toEqual([...companies].sort());
    for (const [i, company] of companies.entries()) {
      const write = writes.find((item) => item.name === company);
      expect(write?.key).toBe(`clawql-mandate:${ids[i]}`);
      expect(write?.authorization).toBe(`Bearer ${PROVIDER_KEY[company]}`);
    }
  });

  it("allows a tenantId that matches the request tenant when the org id differs", async () => {
    const result = await runWithMcpRequestContext(
      { tenantId: "tenant_hold_a", orgId: COMPANY_A, sessionId: "session-1" },
      () =>
        executeClawqlOperation({
          operationId: "createItem",
          args: { name: "first" },
          tenantId: "tenant_hold_a",
        })
    ).then((content) => answer(content));
    expect(result.status).toBe("mandate_required");
    expect(received).toEqual([]);
  });

  it("refuses a tenantId that is not this request's company", async () => {
    await expect(
      runWithMcpRequestContext({ tenantId: COMPANY_A, orgId: COMPANY_A }, () =>
        executeClawqlOperation({
          operationId: "createItem",
          args: { name: "first" },
          tenantId: COMPANY_B,
        })
      )
    ).resolves.toEqual([
      expect.objectContaining({
        text: expect.stringContaining("does not match this request"),
      }),
    ]);
    expect(received).toEqual([]);
  });

  it("does not name either company when they do not match", async () => {
    const mismatch = await runWithMcpRequestContext({ tenantId: COMPANY_B }, () =>
      held("any", COMPANY_A).catch((error: Error) => error.message)
    );

    expect(mismatch).toMatch(/Cross-tenant org_id mismatch/);
    expect(mismatch).not.toContain(COMPANY_A);
    expect(mismatch).not.toContain(COMPANY_B);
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

/**
 * API keys made in the console, used on a separately running gateway over MCP.
 * Console and gateways share one Postgres and have their own disks.
 *
 * Skips when `CLAWQL_STATE_DATABASE_URL` is not set.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readJsonObjectFile, stateDatabaseUrl } from "clawql-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { managedRequest } from "@/test-utils/d6b-wire-harness";

import { startConsoleOrg, type ConsoleOrg } from "../../../../../test-utils/console-org";
import {
  callTool,
  freePort,
  mcpRequest,
  startFakeProvider,
  startGateway,
  type FakeProvider,
  type GatewayProcess,
} from "../../../../../test-utils/gateway-harness";
import { GET, POST } from "./route";

const ORG_A = "org_keys_gateway_a";
const ORG_B = "org_keys_gateway_b";
const LIST_REPOS = "repos/list-for-authenticated-user";

describe.skipIf(!stateDatabaseUrl())("console API keys on a running gateway", () => {
  let org: ConsoleOrg;
  let provider: FakeProvider;
  let gateway: GatewayProcess;
  let gatewayEnv: NodeJS.ProcessEnv;
  let ana: string;
  let bo: string;

  beforeAll(async () => {
    provider = await startFakeProvider();
    org = await startConsoleOrg({ orgIds: [ORG_A, ORG_B] });
    ana = await org.signIn("user-ana", { role: "Billing admin" });
    bo = await org.signIn("user-bo", { role: "Billing admin", orgId: ORG_B });
    gatewayEnv = {
      ...org.gatewayEnv,
      // Without a Vault this is a plain hosted test gateway, not a production one.
      NODE_ENV: "test",
      CLAWQL_API_BASE_URL: provider.baseUrl,
    };
    gateway = await startGateway({ env: gatewayEnv });
  }, 180_000);

  afterAll(async () => {
    await gateway?.close();
    await provider?.close();
    await org?.close();
  });

  beforeEach(() => {
    provider.requests.length = 0;
    provider.intercept = undefined;
  });

  function refusedCalls(home: string) {
    const db = new DatabaseSync(join(home, "worm", "clawql-worm.sqlite"), { readOnly: true });
    try {
      return db
        .prepare("SELECT entry_json FROM worm_entries ORDER BY chain_index")
        .all()
        .map((row) => JSON.parse(String(row.entry_json)))
        .filter((entry) => entry.type === "TOOL_CALL_RESULT" && entry.metadata.ok === false)
        .map((entry) => entry.metadata);
    } finally {
      db.close();
    }
  }

  it("GW-01: the full key is returned once; the list has only its prefix", async () => {
    const res = await POST(
      managedRequest(ana, {
        method: "POST",
        body: JSON.stringify({ name: "ci-bot", scope: ["search", "memory"] }),
      })
    );
    const created = (await res.json()) as { secret: string; key: { id: string } };
    const listText = await (await GET(managedRequest(ana, { method: "GET" }))).text();
    const listed = (JSON.parse(listText) as { keys: { id: string; name: string; canUse: string }[] })
      .keys;
    const row = listed.find((key) => key.name === "ci-bot")!;
    expect(row.canUse).toBe("Tools, Memory");
    expect(created.secret.startsWith(`${row.id}_`)).toBe(true);
    const secretPart = created.secret.slice(row.id.length + 1);
    expect(secretPart.length).toBeGreaterThan(20);
    expect(listText).not.toContain(secretPart);
    expect(listText).not.toContain("secretHash");
  });

  it("GW-06: a call outside the key's scopes is refused with the reason, before anything is sent, and audited", async () => {
    const { secret } = await org.issueKey(ana, ["search"]);
    const target = { baseUrl: gateway.baseUrl, apiKey: secret };
    for (const [tool, args] of [
      ["execute", { operationId: LIST_REPOS, args: {} }],
      ["memory_recall", { query: "anything" }],
    ] as const) {
      const refused = await callTool(target, tool, args);
      expect(refused.status).toBe(200);
      expect(refused.body.result?.isError).toBe(true);
      expect(refused.text).toBe(`Tool "${tool}" is outside session ATR scope [search]`);
      const recorded = refusedCalls(org.gatewayHome).filter((entry) => entry.toolName === tool);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        orgId: ORG_A,
        actor: "user-ana",
        detail: expect.stringContaining("outside session ATR scope [search]"),
      });
    }
    expect(provider.requests).toEqual([]);
    const allowed = await callTool(target, "search", { query: "list repositories" });
    expect(allowed.body.result?.isError).not.toBe(true);
  });

  it("GW-07: no key and a wrong key get 401, and Org B's key cannot act for Org A", async () => {
    const orgB = await org.issueKey(bo);
    const wrong = `${orgB.secret.slice(0, -4)}AAAA`;
    for (const apiKey of [undefined, "not-a-key", wrong]) {
      const res = await mcpRequest({ baseUrl: gateway.baseUrl, apiKey, method: "tools/list" });
      expect(res.status, String(apiKey)).toBe(401);
      expect(res.body.result).toBeUndefined();
    }
    const asOrgA = await mcpRequest({
      baseUrl: gateway.baseUrl,
      apiKey: orgB.secret,
      headers: { "x-clawql-org-id": ORG_A },
      method: "tools/list",
    });
    expect(asOrgA.status).toBe(403);
    expect(asOrgA.body.result).toBeUndefined();
  });

  it("GW-10: a call the policy blocks is refused, and the reason shows in that org's activity only", async () => {
    const { secret } = await org.issueKey(ana);
    const refused = await callTool({ baseUrl: gateway.baseUrl, apiKey: secret }, "memory_ingest", {
      title: "policy/refund-limits",
      insights: "should not be written",
    });
    expect(refused.text).toContain("Policy blocks this call: restricted folder");

    const { GET: activity } = await import("../audit/route");
    const entriesFor = async (token: string) => {
      const res = await activity(managedRequest(token, { method: "GET" }));
      return ((await res.json()) as { entries: { action: string; outcome: string }[] }).entries;
    };
    const mine = (await entriesFor(ana)).filter((entry) => entry.action === "policy.deny");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.outcome).toContain("Policy blocks this call: restricted folder");
    expect((await entriesFor(bo)).filter((entry) => entry.action === "policy.deny")).toEqual([]);
  });

  it("GW-16: a key revoked in the console is refused by both gateways within 2 seconds, with old key files still on disk", async () => {
    const { secret, id } = await org.issueKey(ana);
    const consoleStore = join(org.consoleHome, "orgs", ORG_A, "Auth", "api-keys.json");
    const oldFile = JSON.stringify(await readJsonObjectFile(consoleStore));
    expect(oldFile).toContain(id);

    const secondHome = await mkdtemp(join(tmpdir(), "clawql-keys-gateway-b-"));
    const homes = [org.gatewayHome, secondHome];
    const files = homes.map((home) => join(home, "orgs", ORG_A, "Auth", "api-keys.json"));
    for (const file of files) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, oldFile);
    }
    const second = await startGateway({
      env: { ...gatewayEnv, CLAWQL_HOME: secondHome, CLAWQL_OBSIDIAN_VAULT_PATH: secondHome },
    });
    try {
      const status = async (baseUrl: string) =>
        (await mcpRequest({ baseUrl, apiKey: secret, method: "tools/list" })).status;
      const both = () => Promise.all([status(gateway.baseUrl), status(second.baseUrl)]);
      expect(await both()).toEqual([200, 200]);

      const revokedAt = Date.now();
      const revoke = await POST(
        managedRequest(ana, {
          method: "POST",
          body: JSON.stringify({ action: "revoke", keyId: id }),
        })
      );
      expect(revoke.status).toBe(200);
      expect(await both()).toEqual([401, 401]);
      expect(Date.now() - revokedAt).toBeLessThan(2_000);
      for (const file of files) expect(await readFile(file, "utf8")).toBe(oldFile);
    } finally {
      await second.close();
      await rm(secondHome, { recursive: true, force: true });
    }
  }, 120_000);

  it("GW-12, OPS-06: killing the gateway mid-call gives the client an error, it reconnects, and the write runs once", async () => {
    const { secret } = await org.issueKey(ana);
    const port = await freePort();
    // Let the write through without an approval; approvals are tested elsewhere.
    const env = { ...gatewayEnv, CLAWQL_OPERATION_RISK_ENFORCE: "0" };
    let running = await startGateway({ env, port });
    const connectClient = async () => {
      const client = new Client({ name: "restart-test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${running.baseUrl}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${secret}` } },
        })
      );
      return client;
    };
    try {
      const client = await connectClient();
      let arrived!: () => void;
      const upstreamGotIt = new Promise<void>((resolve) => (arrived = resolve));
      provider.intercept = (req) => {
        if (req.method === "POST") arrived();
        return req.method === "POST"; // Never answers.
      };
      const inFlight = client
        .callTool({
          name: "execute",
          arguments: {
            operationId: "issues/create",
            args: { owner: "acme", repo: "robots", title: "once" },
          },
        })
        .then(
          () => "answered",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
      await upstreamGotIt;
      await running.kill("SIGKILL");
      expect(await inFlight).toMatch(/fetch failed|terminated|closed/i);

      running = await startGateway({ env, port });
      provider.intercept = undefined;
      const stale = await client.listTools().then(
        () => "ok",
        (error: unknown) => (error as { code?: number }).code
      );
      expect(stale, "an old session is answered with 404 so clients start a new one").toBe(404);

      const again = await connectClient();
      expect((await again.listTools()).tools.length).toBeGreaterThan(0);
      await again.close();
      expect(provider.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    } finally {
      await running.close();
    }
  }, 120_000);
});

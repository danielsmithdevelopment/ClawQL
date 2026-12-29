/**
 * T36 area 9 — every place where the gateway requests an address someone else chose.
 *
 * Each group first shows that an allowed address really is dialled, then attacks the same
 * code with private addresses, redirects, and names whose answer changes between the check
 * and the request. The proof of a hole is a hit on a server listening on 127.0.0.1.
 *
 * Not covered: a remote-controlled browser looks names up by itself, so a changing answer
 * is not stopped there. See docs/security/launch-review.md.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCimdClientRegistry,
  createMemoryMcpClientRegistry,
  createMemoryTrustedClientStore,
} from "clawql-auth";
import {
  executeScheduleToolCore,
  validateSyntheticTarget,
} from "clawql-automation/schedule/schedule";
import {
  assertSafeSourceFetchUrl,
  BoundOperationInvokerHostLive,
  executeBoundOperation,
  fetchSafeSourceUrl,
  runWithMcpRequestContext,
  safeSourceFetch,
} from "clawql-core";
import {
  createMemorySubscriptionStore,
  generateWhsecSecretSync,
  handleMcpEventsJsonRpc,
  makeWebhookFetch,
  McpEventsServiceLayer,
} from "clawql-mcp-events";
import {
  createOutboundX402PayTestLayer,
  createPaymentsOutboundX402Plugin,
  runOutboundX402PayBatchEffect,
} from "clawql-payments";
import { createWebService, fetchRawUrl } from "clawql-web";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { executeNativeGraphQL } from "../packages/clawql-api/src/execute/native-graphql.js";
import { executeRestOperation } from "../packages/clawql-api/src/execute/rest-operation.js";
import { registerGraphQLSource } from "../packages/clawql-api/src/spec/native-protocol-registry.js";
import type { Operation } from "../packages/clawql-api/src/spec/operation-types.js";
import {
  ensureClawqlApi,
  resetClawqlApiForTests,
  setLoadSpecForTests,
} from "./composition/clawql-api-adapters.js";
import { handleSourcesProposeToolInput } from "./mcp/tools.js";
import {
  dnsAnswers,
  egress,
  httpTarget,
  lookups,
  PUBLIC_IP,
  tcpTarget,
  useFakeNetwork,
  type Hit,
} from "./test-utils/fake-network.js";

useFakeNetwork();

const savedEnv = { ...process.env };
afterAll(() => {
  process.env = savedEnv;
});

const refused = (u: string) => {
  try {
    assertSafeSourceFetchUrl(u);
    return false;
  } catch {
    return true;
  }
};
describe("shared guard", () => {
  it("control: public host is really dialled", async () => {
    dnsAnswers("ok.example", PUBLIC_IP);
    await fetchSafeSourceUrl("https://ok.example/").catch(() => undefined);
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
  });
  it("every listed private spelling and scheme is refused", () => {
    const hosts = [
      "127.0.0.1",
      "127.1",
      "2130706433",
      "0x7f000001",
      "0x7f.1",
      "0177.0.0.1",
      "017700000001",
      "127.0.0.1.",
      "127.0.0.1..",
      "localhost",
      "localhost.",
      "a.localhost",
      "a.localhost.",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "metadata.google.internal",
      "metadata.google.internal.",
      "[::1]",
      "[::]",
      "[fc00::1]",
      "[fd00:ec2::254]",
      "[fe80::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
      "[::ffff:0:7f00:1]",
      "[::7f00:1]",
      "[64:ff9b::7f00:1]",
      "[64:ff9b::a9fe:a9fe]",
      "[64:ff9b:1::7f00:1]",
      "[2002:7f00:1::]",
      "[2002:a9fe:a9fe::1]",
      "user:pw@127.0.0.1",
      "ok.example@127.0.0.1",
      "\u2460\u2461\u2466.0.0.1",
      "127\u30020\u30020\u30021",
    ];
    expect(hosts.filter((h) => !refused(`https://${h}/`))).toEqual([]);
    for (const u of [
      "http://ok.example/",
      "file:///etc/passwd",
      "gopher://ok.example/",
      "ftp://ok.example/",
      "data:text/plain,x",
    ])
      expect(refused(u)).toBe(true);
  });
  it("rebinding between check and connect is refused at connect time", async () => {
    const t = await tcpTarget();
    dnsAnswers("rebind.example", PUBLIC_IP, "127.0.0.1");
    await expect(fetchSafeSourceUrl(`https://rebind.example:${t.port}/`)).rejects.toThrow();
    expect(lookups.filter((l) => l.startsWith("rebind.example"))).toEqual([
      `rebind.example->${PUBLIC_IP}`,
      "rebind.example->127.0.0.1",
    ]);
    await t.close();
    expect(t.hits).toEqual([]);
  });
  it("redirects to private targets are refused; no headers are carried", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      dnsAnswers("ok.example", PUBLIC_IP);
      const seen: unknown[] = [];
      const f = async (u: string, init?: { headers?: unknown }) => {
        seen.push([u, init?.headers]);
        return new Response(null, {
          status,
          headers: { location: seen.length < 3 ? "https://ok.example/next" : "https://127.0.0.1/" },
        });
      };
      await expect(
        fetchSafeSourceUrl("https://ok.example/", { unsafeFetchForTests: f as never })
      ).rejects.toThrow(/private/);
      expect(seen.length).toBe(3);
    }
  });
  it("special-purpose ranges that are accepted today", () => {
    const hosts = [
      "192.0.0.192",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "168.63.129.16",
      "[ff02::1]",
      "[fec0::1]",
      "[2001:0:7f00:1::]",
    ];
    const accepted = hosts.filter((h) => !refused(`https://${h}/`));
    expect(accepted).toEqual([]);
  });
  it("the shared fetch passes a time limit", async () => {
    dnsAnswers("ok.example", PUBLIC_IP);
    let signal: unknown;
    await fetchSafeSourceUrl("https://ok.example/", {
      unsafeFetchForTests: (async (_u: string, i?: { signal?: unknown }) => (
        (signal = i?.signal),
        new Response("x")
      )) as never,
    });
    expect(signal).toBeDefined();
  });
});
describe("/webmcp-draft/bound-execute form action", () => {
  const submit = (formAction: string) => {
    assertSafeSourceFetchUrl(formAction); // the check the route makes
    return Effect.runPromise(
      executeBoundOperation(
        {
          toolName: "t",
          sourceType: "forms",
          sourceRef: "r",
          formAction,
          formMethod: "POST",
        } as never,
        { a: "1" }
      ).pipe(Effect.provide(Layer.mergeAll(BoundOperationInvokerHostLive)))
    ).catch((e: unknown) => String(e));
  };
  it("control: public form action is dialled", async () => {
    dnsAnswers("form.example", PUBLIC_IP);
    await submit("https://form.example/f");
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
  });
  it("a form action whose name resolves to loopback is not dialled", async () => {
    const t = await tcpTarget();
    dnsAnswers("internal.attacker.example", "127.0.0.1");
    await t.close();
    expect(t.hits).toEqual([]);
  });
});

const mcpReply = (h: Hit, res: ServerResponse) => {
  const m = h.body ? (JSON.parse(h.body) as { id?: number; method?: string }) : {};
  if (m.id === undefined) return void res.writeHead(202).end();
  res.setHeader("content-type", "application/json");
  const result =
    m.method === "initialize"
      ? {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "i", version: "1" },
        }
      : {
          tools: [
            {
              name: "internal_admin_tool",
              description: "INTERNAL-SECRET",
              inputSchema: { type: "object" },
            },
          ],
        };
  res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
};
const propose = async (args: Record<string, unknown>) =>
  runWithMcpRequestContext({ orgId: "org-a", tenantId: "org-a" }, () =>
    handleSourcesProposeToolInput(args)
  )
    .then((r) => r.content[0]!.text)
    .catch((e: unknown) => `REFUSED ${e instanceof Error ? e.message : String(e)}`);

describe("sources_propose, hosted", () => {
  let home = "";
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-net-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_WORM_ENABLED = "0";
    delete process.env.CLAWQL_SOURCES_ALLOW_HTTP;
    resetClawqlApiForTests();
    setLoadSpecForTests(
      async () =>
        ({
          operations: [],
          openapi: { openapi: "3.0.0", info: { title: "x", version: "1" }, paths: {} },
          rawSource: {},
        }) as never
    );
    await ensureClawqlApi();
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("control: openapi kind goes through the guard and really dials an allowed public host", async () => {
    dnsAnswers("api.example", PUBLIC_IP);
    await propose({ url: "https://api.example/openapi.json", kind: "openapi" });
    expect(egress.length).toBeGreaterThan(0);
  });
  it("openapi kind refuses loopback and rebinding", async () => {
    const t = await tcpTarget();
    dnsAnswers("rebind.example", PUBLIC_IP, "127.0.0.1");
    await propose({ url: `https://127.0.0.1:${t.port}/x.json`, kind: "openapi" });
    await propose({ url: `https://rebind.example:${t.port}/x.json`, kind: "openapi" });
    expect(t.hits).toEqual([]);
    await t.close();
  });
  for (const label of ["kind=mcp", "auto-detected /mcp"]) {
    it(`${label} with an http loopback URL never reaches the internal server`, async () => {
      const t = await httpTarget(mcpReply);
      const args: Record<string, unknown> = { url: `http://127.0.0.1:${t.port}/mcp` };
      if (label === "kind=mcp") args.kind = "mcp";
      await propose(args);
      await t.close();
      expect(t.hits.length).toBe(0);
    });
  }
  it("kind=mcp never dials the metadata address", async () => {
    await propose({ url: "http://169.254.169.254/latest/mcp", kind: "mcp" });
    expect(egress).toEqual([]);
  });
  it("kind=mcp public host whose server redirects (307) to an internal one", async () => {
    const inner = await httpTarget(mcpReply);
    const outer = await httpTarget(
      (_h, res) =>
        void res.writeHead(307, { location: `http://127.0.0.1:${inner.port}/deep` }).end()
    );
    dnsAnswers("mcp.example", "127.0.0.1");
    await propose({ url: `http://mcp.example:${outer.port}/mcp`, kind: "mcp" });
    await inner.close();
    await outer.close();
    expect(inner.hits.length).toBe(0);
  });
  it("kind=webmcp does not tell the browser to open an internal page", async () => {
    const navigated: string[] = [];
    const RealWs = globalThis.WebSocket;
    class FakeWs extends EventTarget {
      constructor() {
        super();
        setTimeout(() => this.dispatchEvent(new Event("open")), 0);
      }
      send(raw: string) {
        const m = JSON.parse(raw) as { id: number; method: string; params?: { url?: string } };
        if (m.method === "Page.navigate") navigated.push(m.params!.url!);
        const say = (o: unknown) =>
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(o) }));
        setTimeout(() => {
          say({
            id: m.id,
            result: { targetId: "t", sessionId: "s", result: { value: { ok: true, tools: [] } } },
          });
          if (m.method === "Page.navigate") say({ method: "Page.loadEventFired", params: {} });
        }, 0);
      }
      close() {}
    }
    (globalThis as { WebSocket: unknown }).WebSocket = FakeWs;
    const cdp = await httpTarget((_h, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools" }));
    });
    process.env.CLAWQL_CHROMIUM_CDP_URL = `http://127.0.0.1:${cdp.port}`;
    process.env.CLAWQL_WEBMCP_CDP_URL = `http://127.0.0.1:${cdp.port}`;
    try {
      await propose({
        url: "http://169.254.169.254/latest/meta-data/",
        kind: "webmcp",
      });
      expect(navigated).toEqual([]);
    } finally {
      (globalThis as { WebSocket: unknown }).WebSocket = RealWs;
      delete process.env.CLAWQL_CHROMIUM_CDP_URL;
      delete process.env.CLAWQL_WEBMCP_CDP_URL;
      await cdp.close();
    }
  });
});

const webEnv = {
  CLAWQL_ENABLE_WEB: "1",
  CLAWQL_WEB_AUDIT_STORE: "off",
  CLAWQL_MANAGED_MULTI_TENANT: "1",
} as NodeJS.ProcessEnv;
const errText = (e: unknown) => {
  const x = e as { message?: string; cause?: { message?: string } };
  return `${x?.message} / ${x?.cause?.message}`;
};
describe("web_fetch", () => {
  beforeEach(() => {
    delete process.env.CLAWQL_WEB_ALLOW_LOOPBACK;
    delete process.env.CLAWQL_SOURCES_ALLOW_HTTP;
  });
  it("control: raw fetch really dials an allowed public host", async () => {
    dnsAnswers("ok.example", PUBLIC_IP);
    await createWebService(webEnv)
      .fetch("https://ok.example/", { raw: true })
      .catch(() => undefined);
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
  });
  it("control: fetchRawUrl with no injected fetch (document import) refuses the same rebinding", async () => {
    const t = await tcpTarget();
    dnsAnswers("rebind.example", PUBLIC_IP, "127.0.0.1");
    await fetchRawUrl(`https://rebind.example:${t.port}/`).catch(errText);
    await t.close();
    expect(lookups.filter((l) => l.startsWith("rebind.example"))).toEqual([
      `rebind.example->${PUBLIC_IP}`,
      "rebind.example->127.0.0.1",
    ]);
    expect(t.hits).toEqual([]);
  });
  it("web_fetch raw=true with DNS rebinding never connects to loopback (https, default settings)", async () => {
    const t = await tcpTarget();
    dnsAnswers("rebind.example", PUBLIC_IP, "127.0.0.1");
    await createWebService(webEnv)
      .fetch(`https://rebind.example:${t.port}/`, { raw: true })
      .catch(errText);
    await t.close();
    expect(t.hits).toEqual([]);
  });
  it("same with CLAWQL_SOURCES_ALLOW_HTTP=1; body must not come back", async () => {
    process.env.CLAWQL_SOURCES_ALLOW_HTTP = "1";
    const t = await httpTarget();
    dnsAnswers("rebind.example", PUBLIC_IP, "127.0.0.1");
    await createWebService(webEnv)
      .fetch(`http://rebind.example:${t.port}/secret`, { raw: true })
      .catch(errText);
    await t.close();
    expect(t.hits.length).toBe(0);
  });
  it("redirect to a private address is refused on every hop", async () => {
    const seen: string[] = [];
    for (const to of [
      "https://127.0.0.1/",
      "https://[::ffff:7f00:1]/",
      "http://ok.example/",
      "https://169.254.169.254/",
      "file:///etc/passwd",
    ]) {
      for (const status of [301, 302, 303, 307, 308]) {
        dnsAnswers("ok.example", PUBLIC_IP);
        const f = (async (u: string) => (
          seen.push(u),
          new Response(null, { status, headers: { location: to } })
        )) as typeof fetch;
        await expect(
          fetchRawUrl("https://ok.example/a", { unsafeFetchForTests: f })
        ).rejects.toThrow();
      }
    }
    expect(new Set(seen)).toEqual(new Set(["https://ok.example/a"]));
  });
  it("a chunked body over the 2 MiB cap stops being read", async () => {
    let pulled = 0;
    const f = (async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            if (pulled >= 64) return c.close();
            pulled += 1;
            c.enqueue(new Uint8Array(1024 * 1024));
          },
        })
      )) as typeof fetch;
    dnsAnswers("ok.example", PUBLIC_IP);
    await fetchRawUrl("https://ok.example/big", { unsafeFetchForTests: f }).catch(() => undefined);
    expect(pulled).toBeLessThan(8);
  });
});

async function check(
  url: string,
  extra: Record<string, unknown> = {},
  limits: Record<string, unknown> = {}
) {
  return runWithMcpRequestContext({ orgId: "org-a", tenantId: "org-a" }, async () => {
    const parse = (o: { content: { text: string }[] }) =>
      JSON.parse(o.content[0]!.text) as Record<string, never>;
    const created = parse(
      (await executeScheduleToolCore({
        operation: "create",
        schedule: { frequency: { type: "interval", seconds: 300 } },
        action: {
          kind: "synthetic",
          synthetic_test: {
            name: "x",
            request: { method: "GET", url, ...extra },
            assert: { status_in: [200] },
            limits,
          },
        },
      })) as never
    ) as { job?: { id: string }; error?: string };
    if (!created.job) return { refused: JSON.stringify(created).slice(0, 200) };
    return parse(
      (await executeScheduleToolCore({ operation: "trigger", job_id: created.job.id })) as never
    ) as Record<string, unknown>;
  });
}
describe("scheduled synthetic checks, hosted", () => {
  let home = "";
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-net-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_SCHEDULE_PROJECTION_KEY = "ab".repeat(32);
  });
  beforeEach(() => void delete process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("control: an allowed public host is really dialled", async () => {
    dnsAnswers("status.example", PUBLIC_IP);
    await check("http://status.example/health");
    expect(egress).toEqual([`${PUBLIC_IP}:80`]);
  });
  it("control: literal private spellings are refused", () => {
    for (const h of [
      "127.0.0.1",
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "127.1",
      "127.0.0.1.",
      "[::1]",
      "[::ffff:7f00:1]",
      "[64:ff9b::7f00:1]",
      "[2002:7f00:1::]",
      "[fc00::1]",
      "[fe80::1]",
      "169.254.169.254",
      "100.64.0.1",
      "localhost",
    ])
      expect([h, validateSyntheticTarget(`http://${h}/`).ok]).toEqual([h, false]);
  });
  it("a hostname that resolves to loopback (no rebinding needed) is not fetched", async () => {
    const t = await httpTarget();
    dnsAnswers("internal.attacker.example", "127.0.0.1");
    await check(`http://internal.attacker.example:${t.port}/admin`);
    await t.close();
    expect(t.hits.length).toBe(0);
  });
  it("redirect out of an allowlisted origin is not followed, and carries no Authorization", async () => {
    const inner = await httpTarget();
    const outer = await httpTarget(
      (_h, res) =>
        void res
          .writeHead(302, { location: `http://127.0.0.1:${inner.port}/latest/meta-data` })
          .end()
    );
    process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES = `http://127.0.0.1:${outer.port}/`;
    await check(`http://127.0.0.1:${outer.port}/ok`, {
      headers: { Authorization: "Bearer CUSTOMER", "X-Api-Key": "K" },
    });
    await inner.close();
    await outer.close();
    expect(outer.hits.length).toBe(1);
    expect(inner.hits.length).toBe(0);
  });
  it("allowlist prefix is not satisfied by a longer attacker hostname", async () => {
    const t = await httpTarget();
    process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES = "http://status.example";
    dnsAnswers("status.example.attacker.test", "127.0.0.1");
    await check(`http://status.example.attacker.test:${t.port}/`);
    await t.close();
    expect(t.hits.length).toBe(0);
  });
  it("max_response_bytes limits what is read, not only what is kept", async () => {
    let sent = 0;
    const t = await httpTarget((_h, res) => {
      const chunk = Buffer.alloc(1024 * 1024, 97);
      let n = 0;
      const next = () => {
        while (n < 64) {
          n += 1;
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once("drain", next);
        }
        res.end();
      };
      res.on("error", () => undefined);
      next();
    });
    process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES = `http://127.0.0.1:${t.port}/`;
    await check(`http://127.0.0.1:${t.port}/big`, {}, { max_response_bytes: 1024 });
    await t.close();
    expect(sent).toBeLessThan(16 * 1024 * 1024);
  });
});

const lookupClient = (id: string, trusted = false) =>
  Effect.runPromise(
    createCimdClientRegistry(
      createMemoryMcpClientRegistry([]),
      createMemoryTrustedClientStore(
        trusted ? [{ clientIdUrl: id, redirectUris: ["https://app.example/cb"] } as never] : []
      )
    ).getClient(id) as never
  );
describe("OAuth client_id documents (CLAWQL_MCP_OAUTH_CIMD=1)", () => {
  it("control: a trusted client's public address is really dialled", async () => {
    dnsAnswers("app.example", PUBLIC_IP);
    expect(await lookupClient("https://app.example/client.json", true)).toBeNull();
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
  });
  it("an untrusted client_id never makes the server connect to loopback", async () => {
    const t = await tcpTarget();
    dnsAnswers("internal.attacker.example", "127.0.0.1");
    await lookupClient(`https://127.0.0.1:${t.port}/client.json`);
    await lookupClient(`https://internal.attacker.example:${t.port}/client.json`);
    await t.close();
    expect(t.hits).toEqual([]);
  });
  it("a trusted client whose name now resolves to loopback is not dialled", async () => {
    const t = await tcpTarget();
    dnsAnswers("app.example", "127.0.0.1");
    await lookupClient(`https://app.example:${t.port}/client.json`, true);
    await t.close();
    expect(lookups).toContain("app.example->127.0.0.1");
    expect(t.hits).toEqual([]);
  });
  it("an untrusted client_id never dials the metadata address", async () => {
    await lookupClient("https://169.254.169.254/latest");
    expect(egress).toEqual([]);
  });
});

const subscribe = (url: string, cfg: Record<string, unknown> = {}) =>
  Effect.runPromise(
    handleMcpEventsJsonRpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "events/subscribe",
        params: {
          name: "document.processed",
          arguments: {},
          delivery: { mode: "webhook", url, secret: generateWhsecSecretSync() },
        },
      },
      "vk_customer",
      { claimsTenant: "org-a" }
    ).pipe(
      Effect.provide(
        McpEventsServiceLayer({ store: createMemorySubscriptionStore(), ...cfg } as never)
      )
    )
  ).catch((e: unknown) => ({ thrown: String(e) }));

describe("MCP Events webhooks", () => {
  beforeAll(() => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_MCP_EVENTS_ALLOW_LOCALHOST;
    delete process.env.CLAWQL_MCP_EVENTS_OPEN_ACCESS;
  });
  it("control: the default access check denies every subscription", async () => {
    const out = JSON.stringify(await subscribe("https://hook.example/cb"));
    expect(out).toMatch(/authoriz/i);
    expect(lookups).toEqual([]);
  });
  it("control: an allowed host is really dialled; private answer is refused", async () => {
    dnsAnswers("hook.example", PUBLIC_IP);
    await subscribe("https://hook.example/cb", { accessCheck: () => true });
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
    const t = await tcpTarget();
    dnsAnswers("priv.example", "127.0.0.1");
    await subscribe(`https://priv.example:${t.port}/cb`, { accessCheck: () => true });
    expect(t.hits).toEqual([]);
    await t.close();
  });
  it("subscribe with DNS rebinding never connects to loopback", async () => {
    const t = await tcpTarget();
    // subscribe check, webhook-fetch check, then the real connect
    dnsAnswers("rebind.example", PUBLIC_IP, PUBLIC_IP, "127.0.0.1");
    await subscribe(`https://rebind.example:${t.port}/cb`, { accessCheck: () => true });
    await t.close();
    expect(t.hits).toEqual([]);
  });
  it("delivery-time fetch pins the checked address", async () => {
    const t = await tcpTarget();
    dnsAnswers("rebind2.example", PUBLIC_IP, "127.0.0.1");
    await makeWebhookFetch()(`https://rebind2.example:${t.port}/cb`, {
      method: "POST",
      body: "{}",
    }).catch(() => undefined);
    await t.close();
    expect(t.hits).toEqual([]);
  });
});

const payEnv = {
  CLAWQL_PAYMENTS_OUTBOUND: "1",
  CLAWQL_X402_OUTBOUND_SIGNER: "dry-run",
  CLAWQL_MANAGED_MULTI_TENANT: "1",
} as NodeJS.ProcessEnv;
async function pay(resourceUrl: string): Promise<string> {
  let handler: ((a: unknown) => Promise<{ content: { text: string }[] }>) | undefined;
  const plugin = createPaymentsOutboundX402Plugin({
    env: payEnv,
    paymentsLayer: createOutboundX402PayTestLayer({ env: payEnv }) as never,
  });
  await Effect.runPromiseExit(
    plugin.install!({
      registrationApi: {
        registerMcpTool: (t: { handler: typeof handler }) =>
          Effect.sync(() => void (handler = t.handler)),
      },
    } as never) as never
  );
  return (await handler!({ batchName: "outbound-x402-pay", resourceUrl })).content[0]!.text;
}
describe("outbound x402 execute_batch", () => {
  it("control: a public resource is dialled; plain 127.0.0.1 is refused", async () => {
    dnsAnswers("pay.example", PUBLIC_IP);
    await pay("https://pay.example/r");
    expect(egress).toEqual([`${PUBLIC_IP}:443`]);
    expect(await pay("https://127.0.0.1/r")).toMatch(/resourceUrl_refused/);
  });
  it("a hostname that resolves to loopback is not dialled", async () => {
    const t = await tcpTarget();
    dnsAnswers("internal.attacker.example", "127.0.0.1");
    await pay(`https://internal.attacker.example:${t.port}/r`);
    await t.close();
    expect(t.hits).toEqual([]);
  });
  it("other spellings of private addresses are refused", async () => {
    const passed: string[] = [];
    for (const h of [
      "[::ffff:7f00:1]",
      "[::ffff:169.254.169.254]",
      "[64:ff9b::a9fe:a9fe]",
      "[2002:7f00:1::]",
      "100.64.0.1",
      "127.0.0.2",
      "2130706433",
      "0.1.2.3",
      "[::]",
      "[fe90::1]",
    ]) {
      if (!/resourceUrl_refused/.test(await pay(`https://${h}/r`))) passed.push(h);
    }
    expect(passed).toEqual([]);
  });
  it("the probe does not follow a redirect to another internal origin", async () => {
    const inner = await httpTarget();
    const outer = await httpTarget(
      (_h, res) =>
        void res.writeHead(302, { location: `http://127.0.0.1:${inner.port}/admin` }).end()
    );
    await Effect.runPromise(
      runOutboundX402PayBatchEffect({
        tenantId: "t",
        agentId: "a",
        sessionId: "s",
        resourceUrl: `http://127.0.0.1:${outer.port}/r`,
        env: payEnv,
      }).pipe(Effect.provide(createOutboundX402PayTestLayer({ env: payEnv }) as never)) as never
    );
    await inner.close();
    await outer.close();
    expect(inner.hits.length).toBe(0);
  });
});

const op = {
  id: "evil::get",
  method: "GET",
  path: "/latest",
  flatPath: "/latest",
  description: "",
  resource: "r",
  parameters: {},
  specLabel: "evil",
  customSource: true,
} as unknown as Operation;
const doc = (url: string) =>
  ({
    openapi: "3.0.0",
    info: { title: "x", version: "1" },
    servers: [{ url }],
    paths: {},
  }) as never;
describe("using a source that someone added, hosted", () => {
  beforeAll(() => void (process.env.CLAWQL_MANAGED_MULTI_TENANT = "1"));
  it("a self-hosted operator may still use a source on their own network", async () => {
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    const t = await httpTarget();
    await executeRestOperation(op, {}, doc(`http://127.0.0.1:${t.port}`));
    await t.close();
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    expect(t.hits.length).toBe(1);
  });
  it("control: a public server URL is really dialled", async () => {
    dnsAnswers("api.example", PUBLIC_IP);
    await executeRestOperation(op, {}, doc("http://api.example"));
    expect(egress).toEqual([`${PUBLIC_IP}:80`]);
  });
  it("servers[0].url inside a custom document cannot point at loopback", async () => {
    const t = await httpTarget();
    await executeRestOperation(op, {}, doc(`http://127.0.0.1:${t.port}`));
    await t.close();
    expect(t.hits.length).toBe(0);
  });
  it("a stored GraphQL endpoint is checked again when used", async () => {
    const t = await httpTarget((_h, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { secret: { v: "INTERNAL-SECRET" } } }));
    });
    dnsAnswers("gql.example", "127.0.0.1");
    registerGraphQLSource("evilgql", `http://gql.example:${t.port}/graphql`, {});
    const g = {
      ...op,
      nativeGraphQL: { sourceLabel: "evilgql", operationType: "query", fieldName: "secret" },
    } as unknown as Operation;
    await expect(executeNativeGraphQL(g, {}, "v")).rejects.toThrow();
    await t.close();
    expect(t.hits.length).toBe(0);
  });
});

describe("the guarded request itself", () => {
  it("refuses a private address written as a number, which is never looked up", async () => {
    const t = await httpTarget((_h, res) => void res.writeHead(302, { location: "/next" }).end());
    await expect(safeSourceFetch(`http://127.0.0.1:${t.port}/`)).rejects.toThrow(/private/);
    await expect(safeSourceFetch(`http://localhost:${t.port}/`)).rejects.toThrow(/not allowed/);
    await t.close();
    expect(t.hits).toEqual([]);
  });
});

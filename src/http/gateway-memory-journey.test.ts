/**
 * Recall through a real gateway process: HTTP, issued API keys, and a restart.
 * MEM-02, MEM-04, MEM-05, MEM-06, MEM-17, MEM-19, MEM-22, POL-06 and POL-10 in
 * docs/release/cloud-behavioral-test-plan.md.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createIssuedApiKeyStore } from "clawql-auth";
import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  damageState,
  removeState,
  seedState,
  stateUrls,
} from "../../scripts/testing/postgres-state/state-store.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const ORG_A = "org-a";
const ORG_B = "org-b";

type Recall = {
  ok?: boolean;
  error?: string;
  results?: { path?: string; snippet?: string }[];
  message?: string;
  withheld?: number;
  withheldReason?: string;
  withheldSetting?: string;
};

type Gateway = { readonly url: string; readonly stop: () => Promise<void> };

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function startGateway(home: string, extraEnv: Record<string, string> = {}): Promise<Gateway> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", "tsx", join(repoRoot, "src/server-http.ts")],
    {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAWQL_HOME: home,
        CLAWQL_ERASURE_TOMBSTONES_PATH: `${home}-tombstones.jsonl`,
        PORT: String(port),
        CLAWQL_AUTH_MODE: "apiKey",
        CLAWQL_API_KEY: "static-operator-key",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        // Hosted startup refuses to run without a dedicated rate-limit secret.
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "gateway-memory-hmac-secret-0123456789abcdef",
        CLAWQL_SPEC_PATH: join(repoRoot, "src/test-utils/fixtures/minimal-petstore.json"),
        CLAWQL_CATALOG_SQLITE: "0",
        CLAWQL_HTTP_SKIP_GRAPHQL: "1",
        // No model download in CI. Recall uses the keyword path.
        CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY: "1",
        CLAWQL_VECTOR_BACKEND: "off",
        ...Object.fromEntries(
          Object.entries({
            ...stateUrls(),
            // Child writes must name this test file, or Postgres mode treats the home as shared.
            PGAPPNAME: process.env.PGAPPNAME,
          }).filter((entry): entry is [string, string] => Boolean(entry[1]))
        ),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (
    !(await fetch(`${url}/healthz`).then(
      () => true,
      () => false
    ))
  ) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`gateway did not start:\n${output.slice(-4000)}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return {
    url,
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    },
  };
}

describe("memory through a real gateway", { timeout: 60_000 }, () => {
  let home: string;
  let gateway: Gateway;
  let keyA: string;
  let keyB: string;
  let savedHome: string | undefined;

  async function issueKey(
    orgId: string,
    aiProvider?: string,
    userId = "user-ana",
    scope: string[] = ["*"]
  ): Promise<string> {
    const path = join(home, "orgs", orgId, "Auth", "api-keys.json");
    await mkdir(join(path, ".."), { recursive: true });
    const issued = await Effect.runPromise(
      createIssuedApiKeyStore({ path }).issue({
        subjectId: userId,
        ownerUserId: userId,
        orgId,
        role: "operator",
        scope,
        ...(aiProvider ? { aiProvider } : {}),
      })
    );
    return issued.secret;
  }

  async function withClient<T>(
    key: string,
    run: (client: Client) => Promise<T>,
    headers: Record<string, string> = {}
  ): Promise<T> {
    const client = new Client({ name: "memory-journey", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${key}`, ...headers } },
      })
    );
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }

  async function call(key: string, name: string, args: Record<string, unknown>): Promise<string> {
    const out = (await withClient(key, (client) => client.callTool({ name, arguments: args }))) as {
      content: { text?: string }[];
    };
    return out.content.map((part) => part.text ?? "").join("\n");
  }

  async function recall(key: string, query: string): Promise<Recall> {
    return JSON.parse(
      await call(key, "memory_recall", { query, sources: ["vault"], limit: 10 })
    ) as Recall;
  }

  async function saveNote(key: string, title: string, insights: string): Promise<string> {
    const saved = JSON.parse(await call(key, "memory_ingest", { title, insights })) as {
      ok: boolean;
      path: string;
    };
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    return saved.path;
  }

  const paths = (found: Recall): string[] => (found.results ?? []).map((hit) => hit.path ?? "");
  const text = (found: Recall, path: string): string =>
    (found.results ?? [])
      .filter((hit) => hit.path === path)
      .map((hit) => hit.snippet ?? "")
      .join("\n");

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-gateway-memory-"));
    // The key index is written under CLAWQL_HOME, where the gateway reads it.
    savedHome = process.env.CLAWQL_HOME;
    process.env.CLAWQL_HOME = home;
    for (const orgId of [ORG_A, ORG_B]) {
      await createOrg(
        {
          orgId,
          billingAdminTenantId: "user-ana",
          billingAdminEmail: "ana@example.com",
          planId: "internal",
        },
        { ...process.env, CLAWQL_HOME: home, CLAWQL_CREDITS_ENABLED: "1" }
      );
    }
    keyA = await issueKey(ORG_A);
    keyB = await issueKey(ORG_B);
    gateway = await startGateway(home);
  }, 90_000);

  afterAll(async () => {
    await gateway?.stop();
    if (savedHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = savedHome;
    await rm(home, { recursive: true, force: true });
    await rm(`${home}-tombstones.jsonl`, { force: true });
  });

  it("MEM-04, MEM-05, MEM-17: names the note that holds a fact, returns both notes a question needs, and still does after a restart", async () => {
    const first = await saveNote(keyA, "Falcon launch", "The falcon launch date is 14 March.");
    const second = await saveNote(keyA, "Osprey budget", "The osprey budget is 9200 euros.");
    await saveNote(keyA, "Canteen menu", "Soup is served on Mondays.");

    const check = async () => {
      const one = await recall(keyA, "What is the osprey budget?");
      expect(paths(one).filter((path) => path !== "Memory/index.md")[0]).toBe(second);
      expect((one.results ?? []).filter((hit) => /9200 euros/.test(hit.snippet ?? ""))).toEqual([
        expect.objectContaining({ path: second }),
      ]);

      const both = await recall(keyA, "falcon launch date and osprey budget");
      expect(text(both, first)).toContain("14 March");
      expect(text(both, second)).toContain("9200 euros");
    };
    await check();
    await gateway.stop();
    gateway = await startGateway(home);
    await check();
  });

  it("MEM-06: says nothing was found, and returns no text, when no note matches", async () => {
    // Org B has never saved a note, like a new customer.
    for (const key of [keyA, keyB]) {
      for (const query of ["wifi password", "zyxwvut qqqpppooo"]) {
        const found = await recall(key, query);
        expect(found.ok, JSON.stringify(found)).toBe(true);
        expect(found.results, query).toEqual([]);
        expect(found.message).toMatch(/^Nothing in memory matches this\./);
      }
    }
  });

  it("POL-06, POL-10: only a key with an allowed provider gets document text, and a damaged settings file withholds it", async () => {
    const orgHome = join(home, "orgs", ORG_A);
    const document = "Memory/uploads/contract.md";
    await mkdir(join(orgHome, "Memory", "uploads"), { recursive: true });
    await mkdir(join(orgHome, "Dashboard"), { recursive: true });
    await writeFile(
      join(orgHome, document),
      `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nThe contract penalty is pennybridgeword.\n`
    );
    const policyFile = join(orgHome, "Dashboard", "data-policy.json");
    const saved = {
      version: 1,
      documents: "cloud_allowed",
      allowedProviders: ["openai"],
      changedBy: "user-ana",
      changedAt: "2026-12-24T00:00:00.000Z",
    };
    await seedState(policyFile, saved);
    const allowedKey = await issueKey(ORG_A, "openai");
    const otherKey = await issueKey(ORG_A, "anthropic");

    const allowed = await recall(allowedKey, "contract penalty");
    expect(text(allowed, document)).toContain("pennybridgeword");
    expect(allowed.withheld).toBe(0);

    const expectWithheld = (found: Recall, reason: RegExp) => {
      expect(JSON.stringify(found)).not.toContain("pennybridgeword");
      expect(paths(found)).not.toContain(document);
      expect(found.withheld).toBe(1);
      expect(found.withheldReason).toMatch(reason);
    };
    expectWithheld(
      await recall(otherKey, "contract penalty"),
      /provider is not one your company allows/
    );
    expectWithheld(await recall(keyA, "contract penalty"), /no aiProvider/);

    for (const damage of ["{ not json", '{"documents":"everything"}']) {
      await damageState(policyFile, process.env, damage);
      expectWithheld(await recall(allowedKey, "contract penalty"), /has not allowed cloud AI/);
    }
    await removeState(policyFile);
    expectWithheld(await recall(allowedKey, "contract penalty"), /has not allowed cloud AI/);
    await seedState(policyFile, saved);
    expect((await recall(allowedKey, "contract penalty")).withheld).toBe(0);
  });

  it("MEM-19: refuses every memory tool with no org and with org id ../org-a, and writes no shared folder", async () => {
    const calls: readonly [string, Record<string, unknown>][] = [
      ["memory_ingest", { title: "Stray", insights: "straynoteword" }],
      ["memory_recall", { query: "falcon" }],
      ["memory_edit", { path: "Memory/falcon-launch.md", old_string: "14", new_string: "15" }],
      ["read_around", { path: "Memory/falcon-launch.md" }],
      ["ingest_external_knowledge", { source: "markdown", dryRun: false }],
    ];
    const post = async (headers: Record<string, string>, name: string, args: unknown) => {
      const res = await fetch(`${gateway.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return { status: res.status, body: await res.text() };
    };
    for (const [name, args] of calls) {
      const noOrg = await post({ authorization: "Bearer static-operator-key" }, name, args);
      expect(noOrg.status, `${name} with no org: ${noOrg.body}`).toBeGreaterThanOrEqual(400);
      expect(noOrg.body).toMatch(/Organization is required|has no plan/);
      for (const authorization of ["Bearer static-operator-key", `Bearer ${keyB}`]) {
        const escape = await post({ authorization, "x-clawql-org-id": "../org-a" }, name, args);
        expect(escape.status, `${name} as ../org-a: ${escape.body}`).toBeGreaterThanOrEqual(400);
        expect(escape.body).toMatch(/has no plan|org/i);
        expect(escape.body).not.toContain("14 March");
      }
    }
    expect((await readdir(home)).filter((name) => /^Memory$/i.test(name))).toEqual([]);
  });

  it("MEM-22: Org B finds nothing Org A stored, for every tool the gateway offers that stores data", async () => {
    const word = "orgaonlyword";
    // A tool in neither list fails this test, so a new storing tool cannot be added untested.
    const storesNothing = [
      "execute",
      "search",
      "skills_get",
      "skills_list",
      "clawql_console",
      "clawql_open_file",
    ];
    const refusedWithoutAChatTurn = [
      "agent_chat_list_threads",
      "agent_chat_prompt_child",
      "agent_chat_start_child",
      "agent_chat_wait_child",
    ];
    // Needs an address to read; `sources_propose parks under org A home` covers the pending item.
    const provenElsewhere = ["sources_propose"];

    const parked = JSON.parse(
      await call(keyA, "clawql_settings_update", { set: { approvalTimeoutMinutes: 37 } })
    ) as { status: string; executionId: string };
    expect(parked.status).toBe("mandate_required");
    const stolen = await call(keyB, "resume", { executionId: parked.executionId });
    expect(stolen).not.toContain("clawql_settings_update");
    expect(stolen).toMatch(/^Unknown execution/);
    expect(await call(keyA, "resume", { executionId: parked.executionId })).toContain("declined");

    // Approvals are off here so that the settings change is stored.
    await gateway.stop();
    gateway = await startGateway(home, { CLAWQL_OPERATION_RISK_ENFORCE: "0" });

    const notePath = await saveNote(keyA, `Plan ${word}`, `The plan is ${word}.`);
    const edited = await call(keyA, "memory_edit", {
      path: notePath,
      old_string: "#### Provenance",
      new_string: `#### Edited ${word}`,
    });
    expect(JSON.parse(edited), edited).toMatchObject({ ok: true });
    await call(keyA, "cache", { operation: "set", key: `key-${word}`, value: word });
    await call(keyA, "audit", {
      operation: "append",
      category: "note",
      action: "saved",
      summary: word,
    });
    await call(keyA, "clawql_settings_update", { set: { approvalTimeoutMinutes: 37 } });

    const lookups: readonly [string, Record<string, unknown>][] = [
      // First, because Org B's own searches below also land in Org B's log.
      ["audit", { operation: "list", limit: 100 }],
      ["memory_recall", { query: `plan ${word}`, sources: ["vault"] }],
      ["read_around", { path: notePath }],
      ["clawql_mentions_search", { query: word }],
      ["cache", { operation: "get", key: `key-${word}` }],
      ["cache", { operation: "list" }],
      ["cache", { operation: "search", query: "key-" }],
      ["clawql_evidence", { action: "list" }],
      ["clawql_settings_read", {}],
    ];
    const stored = (name: string, body: string): boolean =>
      name === "clawql_settings_read"
        ? (JSON.parse(body) as { values: Record<string, unknown> }).values
            .approvalTimeoutMinutes === 37
        : body.replaceAll(`"query":"plan ${word}"`, "").includes(word);
    for (const [name, args] of lookups) {
      const own = await call(keyA, name, args);
      // Nothing in the product writes to the evidence list yet, so Org A has none to find.
      if (name !== "clawql_evidence") expect(stored(name, own), `${name}: Org A's own`).toBe(true);
    }
    for (const [name, args] of lookups) {
      const other = JSON.stringify(JSON.parse((await call(keyB, name, args)) || "{}"));
      const echoed = other.replaceAll(notePath, "").replaceAll(`key-${word}`, "");
      expect(stored(name, echoed), `${name}: ${other}`).toBe(false);
    }
    const editByB = await call(keyB, "memory_edit", {
      path: notePath,
      old_string: word,
      new_string: "changed",
    });
    expect(JSON.parse(editByB)).toMatchObject({ ok: false });
    for (const key of [keyA, keyB]) {
      expect(await call(key, "memory_sync", { dryRun: true })).toContain(
        "not available on the hosted service"
      );
      for (const name of refusedWithoutAChatTurn) {
        const refused = await call(key, name, { childSessionId: "acs_1", prompt: "x" });
        expect(refused, name).toMatch(/require a per-turn token/);
      }
    }

    const offered = await withClient(keyA, async (client) =>
      (await client.listTools()).tools.map((tool) => tool.name)
    );
    expect(offered.sort()).toEqual(
      [
        ...new Set([
          ...storesNothing,
          ...refusedWithoutAChatTurn,
          ...provenElsewhere,
          ...lookups.map(([name]) => name),
          "memory_ingest",
          "memory_edit",
          "memory_sync",
          "clawql_settings_update",
          "resume",
        ]),
      ].sort()
    );
  });

  it("MEM-11: text imported from outside is labeled untrusted, and reading it blocks a later write", async () => {
    const path = "Memory/drive/supplier-terms.md";
    // Importing needs an approval of its own, so it runs with approvals off.
    await gateway.stop();
    gateway = await startGateway(home, {
      CLAWQL_EXTERNAL_INGEST: "1",
      CLAWQL_OPERATION_RISK_ENFORCE: "0",
    });
    const imported = await call(keyA, "ingest_external_knowledge", {
      source: "markdown",
      dryRun: false,
      documents: [{ path, markdown: "# Supplier terms\n\nThe supplier discount is driveword." }],
    });
    expect(JSON.parse(imported), imported).toMatchObject({ ok: true });
    await gateway.stop();
    gateway = await startGateway(home);
    const outcome = await withClient(keyA, async (client) => {
      const run = async (name: string, args: Record<string, unknown>) => {
        const out = (await client.callTool({ name, arguments: args })) as {
          content: { text?: string }[];
        };
        return out.content.map((part) => part.text ?? "").join("\n");
      };
      const before = await run("memory_ingest", { title: "Before reading", insights: "clean" });
      const read = await run("memory_recall", { query: "supplier discount", sources: ["vault"] });
      const after = await run("memory_ingest", { title: "After reading", insights: "copied" });
      return { before, read, after };
    });
    expect(JSON.parse(outcome.before)).toMatchObject({ ok: true });
    const note = await readFile(join(home, "orgs", ORG_A, path), "utf8");
    expect(note).toContain('ifc_labels: ["source:untrusted-external"]');
    expect(note).toContain("clawql-tainted");
    expect(outcome.read).toContain("driveword");
    expect(outcome.read).toContain("source:untrusted-external");
    expect(JSON.parse(outcome.after), outcome.after).toMatchObject({
      ok: false,
      mechanism: "untrusted_read_taint",
    });
  });

  it("hides a private note's title from another member's @-mentions", async () => {
    const orgHome = join(home, "orgs", ORG_A);
    await writeFile(
      join(orgHome, "Memory", "severance-plan.md"),
      "---\ntitle: Severance plan\nvisibility: private\nownerUserId: user-ana\n---\nPrivate.\n"
    );
    const mine = await call(keyA, "clawql_mentions_search", { query: "severance" });
    expect(mine).toContain("severance-plan");
    const theirs = await call(
      await issueKey(ORG_A, undefined, "user-max"),
      "clawql_mentions_search",
      {
        query: "severance",
      }
    );
    expect(JSON.parse(theirs)).toEqual({ items: [] });
  });

  it("a key without the memory permission cannot list note titles through @-mentions", async () => {
    await saveNote(keyA, "Kestrel merger", "The kestrel merger closes in June.");
    const searchOnly = await issueKey(ORG_A, undefined, "user-ana", ["search"]);
    expect(await call(searchOnly, "memory_recall", { query: "kestrel" })).toMatch(
      /outside session ATR scope/
    );
    const answer = await call(searchOnly, "clawql_mentions_search", { query: "kestrel" });
    expect.soft(answer).not.toMatch(/kestrel-merger/i);
    expect(answer).toMatch(/outside session ATR scope/);
  });

  it("a default console key can use every ChatGPT tool", async () => {
    await saveNote(keyA, "Merlin audit", "The merlin audit starts in May.");
    const key = await issueKey(ORG_A, undefined, "user-ana", ["execute", "search", "memory"]);
    const file = { name: "note.cqk", resourceUri: "file://note.cqk" };
    const calls: readonly [string, Record<string, unknown>, RegExp][] = [
      ["clawql_settings_read", {}, /approvalTimeoutMinutes/],
      ["clawql_settings_update", { set: { evidenceDetail: "full" } }, /"mandate_required"/],
      ["clawql_mentions_search", { query: "merlin" }, /merlin-audit/i],
      ["clawql_evidence", { action: "list" }, /"entries"/],
      ["clawql_open_file", { file, content: "# note" }, /memory-note/],
      ["clawql_console", {}, /fullscreen/],
    ];
    for (const [name, args, expected] of calls) {
      expect(await call(key, name, args), name).toMatch(expected);
    }
  });

  it("a key without the execute permission cannot change settings, with approvals on or off", async () => {
    const searchOnly = await issueKey(ORG_A, undefined, "user-search-only", ["search"]);
    const settings = async () =>
      (
        JSON.parse(await call(searchOnly, "clawql_settings_read", {})) as {
          values: { approvalTimeoutMinutes: number };
        }
      ).values.approvalTimeoutMinutes;
    for (const enforce of ["1", "0"]) {
      await gateway.stop();
      gateway = await startGateway(home, { CLAWQL_OPERATION_RISK_ENFORCE: enforce });
      const before = await settings();
      const answer = await call(searchOnly, "clawql_settings_update", {
        set: { approvalTimeoutMinutes: 59 },
      });
      const seen = { enforce, before, answer, after: await settings() };
      expect.soft(seen.answer, JSON.stringify(seen)).toMatch(/outside session ATR scope/);
      expect.soft(seen.after, JSON.stringify(seen)).toBe(before);
    }
  });
});

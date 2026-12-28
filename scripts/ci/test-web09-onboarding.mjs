#!/usr/bin/env node
/**
 * WEB-09 (T34 Step 6) — Docs-to-First-MCP-Call Onboarding Verification.
 *
 * Follows the published Cloud getting-started docs (`docs/getting-started/cloud.md`
 * and its Astro mirror `apps/docs-astro/src/content/docs/getting-started/cloud.mdx`)
 * word for word on a brand-new organization:
 *   1. Verifies the published doc and Astro docs mirror contain matching steps & payloads.
 *   2. Provisions a fresh organization in an isolated temp CLAWQL_HOME.
 *   3. Issues a real `cqk_...` API key with the documented `search` + `execute` scopes.
 *   4. Starts the real built Streamable HTTP MCP server (`dist/server-http.js`) on loopback.
 *   5. Verifies unauthenticated and wrong-key calls are rejected (401).
 *   6. Executes the EXACT JSON-RPC payloads extracted from the published guide:
 *      `initialize` -> `Mcp-Session-Id` -> `tools/list` -> `tools/call` (`search`).
 *   7. Asserts Core tools (`search`, `execute`, `audit`, `cache`) are exposed and `search` succeeds.
 *
 * Usage: node scripts/ci/test-web09-onboarding.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const docPath = path.join(repoRoot, "docs/getting-started/cloud.md");
const astroDocPath = path.join(repoRoot, "apps/docs-astro/src/content/docs/getting-started/cloud.mdx");
const serverHttpEntry = path.join(repoRoot, "dist/server-http.js");

function extractDocPayloads(markdown, sourceLabel) {
  const payloads = [];
  const re = /--data\s+'([^']+)'/g;
  let match;
  while ((match = re.exec(markdown))) {
    const raw = match[1];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${sourceLabel} --data payload: ${raw} (${err})`);
    }
    payloads.push({ raw, parsed });
  }
  return payloads;
}

function parseMcpResponseBody(text, contentType) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Empty MCP HTTP response body");
  if ((contentType ?? "").includes("application/json") || trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length === 0) {
    throw new Error(`Expected JSON or SSE data frame, got: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(dataLines[dataLines.length - 1]);
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate loopback port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, stderrLines, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `MCP HTTP server exited early with code ${child.exitCode}:\n${stderrLines.join("")}`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health:\n${stderrLines.join("")}`);
}

async function main() {
  assert(existsSync(docPath), `Missing published doc: ${docPath}`);
  assert(existsSync(astroDocPath), `Missing Astro doc mirror: ${astroDocPath}`);
  assert(
    existsSync(serverHttpEntry),
    `Missing built HTTP server at ${serverHttpEntry} — run npm run build first`
  );

  // 1. Parse and cross-check published docs.
  const docText = readFileSync(docPath, "utf8");
  const astroText = readFileSync(astroDocPath, "utf8");

  assert(docText.includes("Authorization: Bearer"), "Doc must document Authorization: Bearer header");
  assert(docText.includes("Mcp-Session-Id"), "Doc must document Mcp-Session-Id header");
  assert(docText.includes("/mcp"), "Doc must document /mcp endpoint");

  const docPayloads = extractDocPayloads(docText, "docs/getting-started/cloud.md");
  const astroPayloads = extractDocPayloads(
    astroText,
    "apps/docs-astro/src/content/docs/getting-started/cloud.mdx"
  );
  assert(
    docPayloads.length >= 3,
    `Expected at least 3 --data JSON-RPC payloads (initialize, tools/list, tools/call) in cloud.md, found ${docPayloads.length}`
  );
  assert.deepEqual(
    docPayloads.map((p) => p.raw),
    astroPayloads.map((p) => p.raw),
    "docs/getting-started/cloud.md and apps/docs-astro/src/content/docs/getting-started/cloud.mdx payloads drifted"
  );

  const initPayload = docPayloads.find((p) => p.parsed.method === "initialize");
  const listPayload = docPayloads.find((p) => p.parsed.method === "tools/list");
  const searchPayload = docPayloads.find(
    (p) => p.parsed.method === "tools/call" && p.parsed.params?.name === "search"
  );
  assert(initPayload, "Doc missing initialize payload");
  assert(listPayload, "Doc missing tools/list payload");
  assert(searchPayload, "Doc missing tools/call (search) payload");

  // 2. Provision a brand-new org + issue a real cqk_... API key.
  const home = await mkdtemp(path.join(tmpdir(), "clawql-web09-"));
  const orgId = "org_web09_new";
  const orgAuthDir = path.join(home, "orgs", orgId, "Auth");
  await mkdir(orgAuthDir, { recursive: true });
  const apiKeysPath = path.join(orgAuthDir, "api-keys.json");

  const testPriceFile = path.join(
    repoRoot,
    "packages/clawql-payments/src/plans/stripe-prices.test.json"
  );
  const childEnv = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_MANAGED_HOSTING: "1",
    CLAWQL_PRICE_FILE: testPriceFile,
  };

  let child;
  const stderrLines = [];
  try {
    const { Effect } = await import("effect");
    const { createIssuedApiKeyStore } = await import("clawql-auth");
    const { createOrg, processStripeWebhookEvent } = await import("clawql-payments");

    await createOrg(
      {
        orgId,
        displayName: "WEB-09 New Org",
        billingAdminTenantId: "admin-web09",
        billingAdminEmail: "admin@web09.example",
        planId: "clock-small",
        stripeCustomerId: "cus_web09_test",
        stripeSubscriptionId: "sub_web09_test",
      },
      childEnv
    );
    const nowUnix = Math.floor(Date.now() / 1000);
    await processStripeWebhookEvent(
      {
        id: "evt_web09_sub_active",
        object: "event",
        type: "customer.subscription.created",
        created: nowUnix,
        data: {
          object: {
            id: "sub_web09_test",
            object: "subscription",
            customer: "cus_web09_test",
            status: "active",
            current_period_end: nowUnix + 30 * 86400,
            items: { data: [{ price: { id: "price_clock_small" } }] },
          },
        },
      },
      { env: childEnv }
    );

    const store = createIssuedApiKeyStore({ path: apiKeysPath });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "admin-web09",
        orgId,
        label: "web09-first-key",
        scope: ["search", "execute"],
      })
    );
    assert(issued.secret.startsWith("cqk_"), "Issued API key must start with cqk_");

    // 3. Boot real Streamable HTTP MCP server on an ephemeral loopback port.
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [serverHttpEntry], {
      cwd: repoRoot,
      env: {
        ...childEnv,
        PORT: String(port),
        CLAWQL_BIND_HOST: "127.0.0.1",
        CLAWQL_AUTH_MODE: "api_key",
        CLAWQL_API_KEYS_PATH: apiKeysPath,
        CLAWQL_ENABLE_MEMORY: "0",
        CLAWQL_ALLOW_NO_ENFORCEMENT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk) => stderrLines.push(String(chunk)));

    await waitForHealth(baseUrl, child, stderrLines);

    // 4. Confirm unauthenticated & wrong-key calls are refused (401).
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload.raw,
    });
    assert.equal(unauthRes.status, 401, `Expected 401 without key, got ${unauthRes.status}`);

    const wrongKeyRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer cqk_invalid_wrong_key",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload.raw,
    });
    assert.equal(wrongKeyRes.status, 401, `Expected 401 with wrong key, got ${wrongKeyRes.status}`);

    // 5. Step 1 from docs: initialize + capture Mcp-Session-Id.
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.secret}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload.raw,
    });
    const initText = await initRes.text();
    assert.equal(initRes.status, 200, `initialize failed (${initRes.status}): ${initText}`);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert(sessionId && sessionId.trim().length > 0, "initialize did not return Mcp-Session-Id");
    const initJson = parseMcpResponseBody(initText, initRes.headers.get("content-type"));
    assert(initJson.result?.serverInfo, "initialize response missing serverInfo");

    // 6. Step 2 from docs: tools/list with Mcp-Session-Id.
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.secret}`,
        "Mcp-Session-Id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: listPayload.raw,
    });
    const listText = await listRes.text();
    assert.equal(listRes.status, 200, `tools/list failed (${listRes.status}): ${listText}`);
    const listJson = parseMcpResponseBody(listText, listRes.headers.get("content-type"));
    const toolNames = (listJson.result?.tools ?? []).map((t) => t.name);
    for (const requiredTool of ["search", "execute", "audit", "cache"]) {
      assert(
        toolNames.includes(requiredTool),
        `Expected core tool "${requiredTool}" in tools/list, got: ${toolNames.join(", ")}`
      );
    }

    // 7. Step 3 from docs: first MCP call (`search`) on the brand-new org.
    const searchRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.secret}`,
        "Mcp-Session-Id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: searchPayload.raw,
    });
    const searchText = await searchRes.text();
    assert.equal(searchRes.status, 200, `tools/call search failed (${searchRes.status}): ${searchText}`);
    const searchJson = parseMcpResponseBody(searchText, searchRes.headers.get("content-type"));
    assert(!searchJson.error, `search returned JSON-RPC error: ${JSON.stringify(searchJson.error)}`);
    assert(
      Array.isArray(searchJson.result?.content) && searchJson.result.content.length > 0,
      "search tool result missing content array"
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          check: "WEB-09",
          orgId,
          keyPrefix: issued.secret.slice(0, 8),
          sessionIdPresent: true,
          toolsFound: toolNames.filter((n) => ["search", "execute", "audit", "cache"].includes(n)),
          searchReturnedContent: searchJson.result.content.length,
        },
        null,
        2
      )
    );
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await rm(home, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[WEB-09] FAILED:", err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});

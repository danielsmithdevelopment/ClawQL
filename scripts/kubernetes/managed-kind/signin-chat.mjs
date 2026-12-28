#!/usr/bin/env node
/**
 * T30 kind test: sign in and hold one Agent Chat turn against the console that
 * the chart installed. Run by scripts/kubernetes/test-managed-kind.sh.
 *
 * Requests go through a loopback port-forward to the edge proxy, with the real
 * console host name, TLS verification on, and the real /api/auth/login route.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { assertHarnessOff } from "../../../apps/dashboard/e2e-cloud/journey/lib/guards.mjs";
import { CookieJar } from "../../../apps/dashboard/e2e-cloud/journey/lib/http.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const origin = required("MANAGED_KIND_CONSOLE_ORIGIN");
const edgePort = Number(required("MANAGED_KIND_EDGE_PORT"));
const ca = readFileSync(required("MANAGED_KIND_CA_FILE"));
const email = required("MANAGED_KIND_EMAIL");
const password = required("MANAGED_KIND_PASSWORD");
const orgId = required("MANAGED_KIND_ORG_ID");
const modelKey = required("MANAGED_KIND_MODEL_KEY");
const resultsPath = required("MANAGED_KIND_RESULTS");
const host = new URL(origin).hostname;

function call(path, { method = "GET", body, jar, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: edgePort,
        servername: host,
        ca,
        method,
        path,
        timeout: 60_000,
        headers: {
          host,
          origin,
          referer: `${origin}/`,
          accept: "application/json",
          ...(payload === null
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
          ...(jar?.header() ? { cookie: jar.header() } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const setCookies = res.headers["set-cookie"] ?? [];
          jar?.storeFrom({ headers: { getSetCookie: () => setCookies } });
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Not every route answers with JSON.
          }
          resolve({ status: res.statusCode, text, json, setCookies });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

function expectStatus(label, res, expected) {
  if (res.status !== expected) {
    throw new Error(`${label}: expected HTTP ${expected}, got ${res.status}: ${res.text.slice(0, 400)}`);
  }
}

const results = [];
async function check(name, fn) {
  const started = Date.now();
  const evidence = await fn();
  results.push({ name, result: "pass", ms: Date.now() - started, evidence });
  console.log(`PASS ${name} (${Date.now() - started} ms): ${JSON.stringify(evidence)}`);
  return evidence;
}

/** Every /api/e2e route in the source tree, so a new one is covered without an edit here. */
function e2eRoutePaths() {
  const root = join(repoRoot, "apps/dashboard/src/app/api/e2e");
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^route\.tsx?$/.test(entry.name))
    .map((entry) => `/api/e2e/${relative(root, entry.parentPath).replace(/\[[^\]]+\]/g, "x")}`)
    .sort();
}

async function main() {
  assertHarnessOff();
  const jar = new CookieJar();

  await check("signed-out requests are refused", async () => {
    const list = await call("/api/managed/agent-chat");
    expectStatus("signed-out chat list", list, 401);
    const send = await call("/api/managed/agent-chat", { method: "POST", body: { prompt: "hi" } });
    expectStatus("signed-out chat turn", send, 401);
    return { list: list.status, send: send.status };
  });

  await check("a wrong password is refused", async () => {
    const res = await call("/api/auth/login", {
      method: "POST",
      body: { email, password: `${password}x` },
    });
    expectStatus("wrong password", res, 401);
    if (res.setCookies.some((line) => /access-token=[^;]/.test(line))) {
      throw new Error("a refused sign-in set a session cookie");
    }
    return { status: res.status };
  });

  await check("sign-in through /api/auth/login", async () => {
    const res = await call("/api/auth/login", { method: "POST", body: { email, password }, jar });
    expectStatus("sign-in", res, 200);
    if (res.json?.ok !== true || res.json?.email !== email) {
      throw new Error(`unexpected sign-in body: ${res.text.slice(0, 300)}`);
    }
    const session = res.setCookies.find((line) =>
      line.startsWith("clawql-supabase-access-token=")
    );
    if (!session || !/;\s*Secure/i.test(session) || !/;\s*HttpOnly/i.test(session)) {
      throw new Error("sign-in did not set a Secure, HttpOnly session cookie");
    }
    // Issued by the Supabase Auth in the cluster, for this org.
    const claims = JSON.parse(
      Buffer.from(session.split(";", 1)[0].split("=")[1].split(".")[1], "base64url").toString()
    );
    if (claims.app_metadata?.org_id !== orgId) {
      throw new Error("the access token is not for the test org");
    }
    return { status: res.status, issuer: claims.iss, orgId };
  });

  const e2ePaths = e2eRoutePaths();
  await check("every /api/e2e route returns 404, signed in", async () => {
    if (e2ePaths.length === 0) throw new Error("found no /api/e2e routes to check");
    for (const path of e2ePaths) {
      expectStatus(`GET ${path}`, await call(path, { jar }), 404);
      expectStatus(`POST ${path}`, await call(path, { method: "POST", body: {}, jar }), 404);
    }
    return { routes: e2ePaths.length, methods: ["GET", "POST"] };
  });

  await check("add a model key", async () => {
    const res = await call("/api/managed/connections", {
      method: "POST",
      jar,
      body: { action: "add_account", providerId: "openai", secret: modelKey },
    });
    expectStatus("add model key", res, 200);
    return { status: res.status };
  });

  // The fake model only repeats a word it received, so this text proves the
  // prompt reached the provider and the provider's reply came back.
  const word = `journey${randomBytes(8).toString("hex")}`;
  const expectedReply = `Page 2 states: ${word} (source: page 2).`;

  await check("one Agent Chat turn finishes with the expected reply", async () => {
    const turn = await call("/api/managed/agent-chat", {
      method: "POST",
      jar,
      body: {
        prompt: `Repeat this word: ${word}`,
        providerId: "openai",
        modelId: "journey-fake-model",
      },
    });
    expectStatus("chat turn", turn, 200);
    const sessionId = turn.json?.session?.id;
    if (!sessionId) throw new Error(`chat turn returned no session: ${turn.text.slice(0, 300)}`);

    const deadline = Date.now() + 90_000;
    let session = null;
    while (Date.now() < deadline) {
      const listed = await call("/api/managed/agent-chat", { jar });
      expectStatus("chat list", listed, 200);
      session = (listed.json?.sessions ?? []).find((row) => row?.id === sessionId) ?? null;
      if (session?.status === "blocked") break;
      if (session?.status === "idle" && session.messages?.some((m) => m.role === "agent")) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const summary = JSON.stringify({
      status: session?.status,
      reason: session?.reason,
      messages: session?.messages?.map((m) => ({ role: m.role, text: m.text })),
      activity: session?.activity?.map((a) => a.title),
    }).slice(0, 1200);
    if (session?.status !== "idle") throw new Error(`the turn did not finish: ${summary}`);

    const replies = session.messages.filter((m) => m.role === "agent").map((m) => m.text);
    if (replies.length !== 1 || replies[0] !== expectedReply) {
      throw new Error(`unexpected reply, wanted "${expectedReply}": ${summary}`);
    }
    // A reply that was cut off is also saved as "idle", with a system note.
    const notes = session.messages.filter((m) => m.role === "system").map((m) => m.text);
    if (notes.length > 0) throw new Error(`the reply is not complete: ${summary}`);
    if (!session.activity?.some((a) => a.title === "Cloud turn completed")) {
      throw new Error(`no "Cloud turn completed" activity: ${summary}`);
    }
    return { sessionId, status: session.status, reply: replies[0] };
  });
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  results.push({ name: "failed", result: "fail", detail: failure });
  console.error(`FAIL ${failure}`);
}
writeFileSync(resultsPath, `${JSON.stringify({ passed: !failure, results }, null, 2)}\n`);
process.exit(failure ? 1 : 0);

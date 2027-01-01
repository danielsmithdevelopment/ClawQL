/**
 * Model calls on `/v1/chat/completions` through to what the org sees: usage, spend,
 * audit, and nothing from another org. The model provider is a local server.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { bootProcessWormFromEnvEffect, stopProcessWormEffect } from "clawql-audit";
import { createConsoleAuditEncryptedEntriesChecker } from "clawql-core";
import { createInferenceHttpApp } from "clawql-inference";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { spendVsForecastFromUsage } from "@/lib/managed/home-model";
import { forecastMonthUsd, inferenceUsageForOrg } from "@/lib/managed/live/usage";
import type { ManagedUsageSnapshot } from "@/lib/managed/live/usage";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_wire_inference_a";
const ORG_B = "org_wire_inference_b";
const MODEL = "openai/gpt-4o";
/** USD per token for gpt-4o on the published card. */
const RATE_IN = 2.5 / 1_000_000;
const RATE_OUT = 10 / 1_000_000;

type ChatMessage = { role: string; content: string };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * Answers with the number of messages in the conversation and the first one, so a test can
 * tell whether earlier turns arrived. Reports `tokensPerMessage` in and a tenth of it out.
 */
function startModelProvider() {
  const requests: { messages: ChatMessage[]; stream?: boolean }[] = [];
  const state = { tokensPerMessage: 1000 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof requests)[number];
      // The gateway may add a system message of its own.
      body.messages = body.messages.filter((message) => message.role !== "system");
      requests.push(body);
      const last = body.messages.at(-1)!.content;
      if (last.includes("never answer")) return;
      if (last.includes("too long")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "maximum context length is 128000 tokens" } }));
        return;
      }
      const words = `${body.messages.length} messages, first: ${body.messages[0]!.content}`;
      const usage = {
        prompt_tokens: state.tokensPerMessage * body.messages.length,
        completion_tokens: (state.tokensPerMessage / 10) * body.messages.length,
      };
      if (!body.stream) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({ model: "gpt-4o", choices: [{ message: { content: words } }], usage })
        );
        return;
      }
      res.setHeader("content-type", "text/event-stream");
      for (const piece of words.match(/.{1,7}/gs)!) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return { server, requests, state };
}

describe("model calls and the usage an org sees", () => {
  const savedEnv = { ...process.env };
  let stub: SupabaseStub;
  let home: string;
  let provider: ReturnType<typeof startModelProvider>;
  let inference: Server;
  let baseUrl: string;

  beforeEach(async () => {
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-usage-inference-");
    provider = startModelProvider();
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_WORM_LOCAL: "sqlite",
        CLAWQL_WORM_SQLITE_PATH: join(home, "worm.sqlite"),
        CLAWQL_OPENAI_BASE_URL: await listen(provider.server),
        OPENAI_API_KEY: "provider-key",
        CLAWQL_INFERENCE_PROVIDER_TIMEOUT_MS: "400",
      },
    });
    await provisionInternalWireOrg(ORG_A, ORG_B);
    // As `clawql inference serve` boots it.
    await Effect.runPromise(
      bootProcessWormFromEnvEffect(process.env, {
        orgCrypto: {
          env: process.env,
          hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(process.env),
        },
      })
    );
    inference = createServer(createInferenceHttpApp({ env: process.env }));
    baseUrl = await listen(inference);
  });

  afterEach(async () => {
    await Effect.runPromise(stopProcessWormEffect());
    for (const server of [inference, provider.server]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await stub.close();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  async function admin(orgId: string, userId: string) {
    const token = mintAccessTokenJwt({ sub: userId, auth_time: Math.floor(Date.now() / 1000) });
    const email = `${userId}@example.test`;
    stub.users.set(token, {
      id: userId,
      email,
      app_metadata: { role: "Billing admin", org_id: orgId, org_name: orgId },
    });
    await ensureInternalWireMember({ orgId, userId, email, orgRole: "billing_admin" });
    const { POST } = await import("../keys/route");
    const issued = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ name: "app", scope: ["inference", "models"] }),
      })
    );
    const { secret, key } = (await issued.json()) as { secret: string; key: { id: string } };
    return { token, secret, keyId: key.id };
  }

  const chat = (secret: string, body: Record<string, unknown> | string) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: typeof body === "string" ? body : JSON.stringify({ model: MODEL, ...body }),
    });

  async function usageOf(token: string): Promise<ManagedUsageSnapshot> {
    const { GET } = await import("./route");
    const res = await GET(managedRequest(token, { method: "GET" }));
    expect(res.status).toBe(200);
    return ((await res.json()) as { usage: ManagedUsageSnapshot }).usage;
  }

  function auditedResults() {
    const db = new DatabaseSync(join(home, "worm.sqlite"), { readOnly: true });
    try {
      return db
        .prepare("SELECT entry_json FROM worm_entries ORDER BY chain_index")
        .all()
        .map((row) => JSON.parse(String(row.entry_json)))
        .filter((entry) => entry.type === "INFERENCE_RESULT")
        .map((entry) => ({ key: entry.virtualKeyId, ...entry.metadata }));
    } finally {
      db.close();
    }
  }

  /** Three prompts in one conversation, each sent with every turn before it. */
  async function conversation(secret: string, stream: boolean) {
    const messages: ChatMessage[] = [];
    const answers: string[] = [];
    for (const prompt of ["My name is Ana.", "What is my name?", "Say it again."]) {
      messages.push({ role: "user", content: prompt });
      const res = await chat(secret, { messages, stream });
      expect(res.status, res.ok ? "" : await res.clone().text()).toBe(200);
      let answer: string;
      if (stream) {
        const frames = (await res.text())
          .split("\n")
          .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
          .map((line) => JSON.parse(line.slice(6)));
        const pieces = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").filter(Boolean);
        expect(pieces.length).toBeGreaterThan(1);
        answer = pieces.join("");
      } else {
        answer = (await res.json()).choices[0].message.content;
      }
      answers.push(answer);
      messages.push({ role: "assistant", content: answer });
    }
    return { answers, messages };
  }

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])(
    "INF-03 to INF-07, %s: three turns use the earlier ones, and usage, cost and audit match the answers",
    async (_mode, stream) => {
      const ana = await admin(ORG_A, "user-inf-ana");
      const { answers, messages } = await conversation(ana.secret, stream);
      expect(answers).toEqual([
        "1 messages, first: My name is Ana.",
        "3 messages, first: My name is Ana.",
        "5 messages, first: My name is Ana.",
      ]);
      expect(provider.requests.at(-1)!.messages).toEqual(messages.slice(0, -1));

      const tokensIn = 1000 * (1 + 3 + 5);
      const tokensOut = 100 * (1 + 3 + 5);
      const usage = await usageOf(ana.token);
      expect(usage.modelCalls).toEqual({
        calls: 3,
        inputTokens: tokensIn,
        outputTokens: tokensOut,
      });
      const cost = Math.round((tokensIn * RATE_IN + tokensOut * RATE_OUT) * 100) / 100;
      expect(cost).toBe(0.03);
      expect(usage.monthSpent).toBe(cost);
      expect(usage.todaySpent).toBe(cost);
      // Home and Usage both show this.
      expect(spendVsForecastFromUsage(usage).spentLabel).toBe("$0.03");

      const audited = auditedResults();
      expect(audited).toHaveLength(3);
      for (const [index, entry] of audited.entries()) {
        expect(entry).toMatchObject({
          ok: true,
          orgId: ORG_A,
          actor: "user-inf-ana",
          key: ana.keyId,
          modelId: MODEL,
          inputTokens: 1000 * (2 * index + 1),
          outputTokens: 100 * (2 * index + 1),
        });
      }
    }
  );

  it("INF-09: an unknown model, an oversized prompt and a provider timeout give clear errors, cost nothing and are audited", async () => {
    const ana = await admin(ORG_A, "user-inf-ana");
    const prompt = (content: string) => ({ messages: [{ role: "user", content }] });
    const cases = [
      { body: { ...prompt("hi"), model: "no-such-model" }, status: 404, message: "not available" },
      { body: prompt("this is too long"), status: 400, message: "maximum context length" },
      { body: prompt("x".repeat(2_200_000)), status: 413, message: "larger than 2 MB" },
      { body: prompt("never answer"), status: 504, message: "did not answer within 0.4 seconds" },
      {
        body: { ...prompt("never answer"), stream: true },
        status: 504,
        message: "did not answer within 0.4 seconds",
      },
      { body: "{not json", status: 400, message: "not valid JSON" },
    ];
    for (const { body, status, message } of cases) {
      const res = await chat(ana.secret, body);
      const text = await res.text();
      expect(res.status, text).toBe(status);
      expect(JSON.parse(text).error.message).toContain(message);
    }
    const usage = await usageOf(ana.token);
    expect(usage.modelCalls?.calls).toBe(0);
    expect(usage.monthSpent).toBe(0);
    const audited = auditedResults();
    expect(audited.map((entry) => entry.ok)).toEqual(cases.map(() => false));
    for (const [index, entry] of audited.entries()) {
      expect(entry).toMatchObject({ orgId: ORG_A, actor: "user-inf-ana", key: ana.keyId });
      expect(entry.detail).toContain(cases[index]!.message);
    }
  });

  it("INF-10: Org B's calls do not change Org A's usage or spend", async () => {
    const ana = await admin(ORG_A, "user-inf-ana");
    const bo = await admin(ORG_B, "user-inf-bo");
    await conversation(ana.secret, false);
    const { meta: _before, ...before } = await usageOf(ana.token);

    await conversation(bo.secret, false);
    await conversation(bo.secret, true);
    const { meta: _after, ...after } = await usageOf(ana.token);
    expect(after).toEqual(before);
    expect((await usageOf(bo.token)).modelCalls?.calls).toBe(6);
  });

  it("INF-11: spend past the monthly budget shows the percentage and forecast, promises no stop, and calls keep working", async () => {
    const ana = await admin(ORG_A, "user-inf-ana");
    const { POST } = await import("./route");
    const saved = await POST(
      managedRequest(ana.token, {
        method: "POST",
        body: JSON.stringify({ action: "save_limits", monthBudget: 1 }),
      })
    );
    expect(saved.status).toBe(200);
    provider.state.tokensPerMessage = 100_000;
    await conversation(ana.secret, false);

    const usage = await usageOf(ana.token);
    const shown = spendVsForecastFromUsage(usage);
    expect(usage.monthBudget).toBe(1);
    expect(usage.monthSpent).toBe(3.15);
    expect(shown.budgetPct).toBe(315);
    expect(shown.forecast).toBe(forecastMonthUsd(3.15, new Date()));
    expect(shown.forecast).toBeGreaterThanOrEqual(3.15);
    expect(usage.payment.at100).toBe("alert");
    expect(JSON.stringify(usage)).not.toMatch(/hard.?stop|will (?:stop|pause)|blocked at/i);
    expect((await chat(ana.secret, { messages: [{ role: "user", content: "go" }] })).status).toBe(
      200
    );
  });

  it("INF-12: a prompt with a secret or tainted memory is refused before the provider sees it, and audited", async () => {
    const ana = await admin(ORG_A, "user-inf-ana");
    const secrets = [
      ana.secret,
      `sk_live_${"a".repeat(24)}`,
      `ghp_${"b".repeat(36)}`,
      `xoxb-1234-${"c".repeat(20)}`,
      `hvs.${"d".repeat(24)}`,
    ];
    for (const secret of secrets) {
      const res = await chat(ana.secret, {
        messages: [{ role: "user", content: `Use ${secret} to log in.` }],
      });
      expect(res.status, secret.slice(0, 5)).toBe(403);
      expect((await res.json()).error.message).toContain("contains a secret");
    }
    const tainted = await chat(ana.secret, {
      messages: [{ role: "user", content: "note tags: clawql-tainted" }],
    });
    expect(tainted.status).toBe(403);
    expect(provider.requests).toEqual([]);

    const audited = auditedResults();
    expect(audited).toHaveLength(secrets.length + 1);
    expect(audited.every((e) => e.ok === false && e.orgId === ORG_A)).toBe(true);
    expect(audited.at(-1)!.detail).toContain("tainted memory content");
    const trail = await readFile(join(home, "worm.sqlite"), "latin1");
    for (const secret of secrets) expect(trail).not.toContain(secret);
  });

  it("BILL-09: a week of calls adds up day by day, and the forecast is the month at the same rate", async () => {
    const now = new Date("2026-12-16T00:00:00.000Z");
    const rows = Array.from({ length: 7 }, (_, index) => ({
      orgId: ORG_A,
      timestamp: new Date(Date.UTC(2026, 11, 9 + index, 12)).toISOString(),
      modelId: MODEL,
      usage: { inputTokens: 400_000 * (index + 1), outputTokens: 0 },
    }));
    const noise = [
      { ...rows[0]!, orgId: ORG_B },
      { ...rows[0]!, timestamp: "2026-11-30T12:00:00.000Z" },
    ];
    await mkdir(join(home, "Inference"), { recursive: true });
    await writeFile(
      join(home, "Inference", "calls.jsonl"),
      [...rows, ...noise].map((row) => JSON.stringify(row)).join("\n") + '\n{"orgId":"org_wi'
    );
    const rollup = await inferenceUsageForOrg({ orgId: ORG_A, env: process.env, now });
    expect(rollup.month).toMatchObject({ calls: 7, inputTokens: 400_000 * 28 });
    expect(rollup.month.usd).toBeCloseTo(28);
    expect(rollup.daily).toHaveLength(14);
    expect(rollup.daily.filter((day) => day.amount > 0)).toEqual(
      [9, 10, 11, 12, 13, 14, 15].map((day, index) => ({
        label: `Dec ${day}`,
        amount: index + 1,
        ...(day === 12 || day === 13 ? { weekend: true } : {}),
      }))
    );
    const summed = rollup.daily.reduce((total, day) => total + day.amount, 0);
    expect(summed).toBeCloseTo(rollup.month.usd);
    // $28 over 15 of December's 31 days.
    expect(forecastMonthUsd(28, now)).toBeCloseTo((28 * 31) / 15, 2);
    // One call minutes into a month is not multiplied by the whole month.
    expect(forecastMonthUsd(1, new Date("2026-12-01T00:05:00.000Z"))).toBe(31);
  });

  it("counts a call whose org id differs only by case or surrounding space", async () => {
    const now = new Date("2026-12-16T00:00:00.000Z");
    await mkdir(join(home, "Inference"), { recursive: true });
    await writeFile(
      join(home, "Inference", "calls.jsonl"),
      `${JSON.stringify({
        orgId: `  ${ORG_A.toUpperCase()}  `,
        timestamp: "2026-12-10T12:00:00.000Z",
        modelId: MODEL,
        usage: { inputTokens: 400_000, outputTokens: 0 },
      })}\n${JSON.stringify({
        orgId: ORG_B,
        timestamp: "2026-12-10T12:00:00.000Z",
        modelId: MODEL,
        usage: { inputTokens: 400_000, outputTokens: 0 },
      })}\n`
    );
    const rollup = await inferenceUsageForOrg({ orgId: ` ${ORG_A} `, env: process.env, now });
    expect(rollup.month.calls).toBe(1);
  });
});

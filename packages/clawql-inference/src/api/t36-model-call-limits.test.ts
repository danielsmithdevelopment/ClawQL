/** T36 attacks on what a model call costs: parallel, repeated, streamed and with tools. */
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsageStore, CreditsLedgerService } from "clawql-payments";
import { resetPaymentsEffectRuntimeForTests, runPaymentsEffect } from "clawql-payments/plugin";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInferenceGateway } from "../gateway.js";
import { createOpenAiAdapter } from "../plugin/adapters/openai.js";
import { createInferenceHttpApp } from "./server.js";

let home: string;
let model: Server;
let api: Server;
let modelCalls: number;
let modelStatus: number;

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function start(settings: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    CLAWQL_HOME: home,
    CLAWQL_HOSTED_MODE: "1",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    CLAWQL_PRICE_FILE: fileURLToPath(
      new URL("../../../clawql-payments/src/plans/stripe-prices.test.json", import.meta.url)
    ),
    ...settings,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  resetPaymentsEffectRuntimeForTests();
  const adapter = createOpenAiAdapter({ apiKey: "k", baseUrl: `${await listen(model)}/v1` });
  const providers = new Map([["openai", adapter]]);
  const gateway = createInferenceGateway({ env, semanticCache: false, fallback: false, providers });
  api = createServer(createInferenceHttpApp({ gateway, env, registry: providers }));
  const base = await listen(api);
  const ask = async (extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        ...extra,
      }),
    });
    return { status: res.status, text: await res.text() };
  };
  return { env, ask };
}

const topUp = (env: NodeJS.ProcessEnv, amountCents: number) =>
  runPaymentsEffect(
    Effect.gen(function* () {
      const ledger = yield* CreditsLedgerService;
      yield* ledger.settleTopup({ tenantId: "default", paymentIntentId: "pi_test", amountCents });
    }),
    env
  );
const balance = (env: NodeJS.ProcessEnv) =>
  runPaymentsEffect(
    Effect.gen(function* () {
      const ledger = yield* CreditsLedgerService;
      return (yield* ledger.getAccount("default")).balanceCents;
    }),
    env
  );

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t36-model-calls-"));
  await mkdir(join(home, "Payments"), { recursive: true });
  await writeFile(
    join(home, "Payments", "payments.json"),
    JSON.stringify({ plan: "clock-small", tenantId: "default" })
  );
  modelCalls = 0;
  modelStatus = 200;
  model = createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      modelCalls += 1;
      if (modelStatus !== 200) {
        res.writeHead(modelStatus).end("{}");
        return;
      }
      if ((JSON.parse(raw) as { stream?: boolean }).stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-4o", choices: [{ message: { content: "pong" } }] }));
    });
  });
});

afterEach(async () => {
  for (const server of [api, model]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  resetPaymentsEffectRuntimeForTests();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
const WAYS = {
  plain: {},
  streamed: { stream: true },
  "with tools": { tools },
  "with tools, streamed": { tools, stream: true },
} as const;

describe.each(Object.entries(WAYS))("%s model calls", (_name, extra) => {
  it("20 at once stop at the plan's 5 calls a month", async () => {
    const { env, ask } = await start({
      CLAWQL_PAYMENTS_ENFORCE_INFERENCE: "1",
      CLAWQL_CREDITS_ENABLED: "0",
    });
    const answers = await Promise.all(Array.from({ length: 20 }, () => ask(extra)));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(5);
    expect(answers.filter((a) => a.status === 402)).toHaveLength(15);
    expect(modelCalls).toBe(5);
    expect((await createUsageStore(env).getUsage("default")).inferenceCalls).toBe(5);
  });

  it("each call takes credits, even when the caller repeats a correlation id", async () => {
    const { env, ask } = await start({
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CREDITS_ENFORCE_INFERENCE: "1",
      CLAWQL_CREDITS_INFERENCE_COST_CENTS: "25",
    });
    await topUp(env, 50);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await ask(extra, { "x-correlation-id": "the-same-one" })).status);
    }
    expect(statuses).toEqual([200, 200, 402, 402]);
    expect(modelCalls).toBe(2);
    expect(await balance(env)).toBe(0);
  });

  it("a call the model refused costs nothing", async () => {
    const { env, ask } = await start({
      CLAWQL_PAYMENTS_ENFORCE_INFERENCE: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CREDITS_ENFORCE_INFERENCE: "1",
      CLAWQL_CREDITS_INFERENCE_COST_CENTS: "25",
    });
    await topUp(env, 50);
    modelStatus = 400;
    // A stream that already began is cut off, so the answer may not be readable.
    await ask(extra).catch(() => undefined);
    expect(modelCalls).toBeGreaterThan(0);
    expect(await balance(env)).toBe(50);
    expect((await createUsageStore(env).getUsage("default")).inferenceCalls).toBe(0);
  });
});

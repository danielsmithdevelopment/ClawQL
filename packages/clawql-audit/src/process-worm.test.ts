import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditError } from "./errors.js";
import {
  auditFailureText,
  bootProcessWormFromEnv,
  bootProcessWormFromEnvEffect,
  appendProcessWormEffect,
  getProcessWormAppendFailureCount,
  getProcessWormService,
  processWormBootState,
  resetProcessWormForTests,
  setProcessWormCompany,
} from "./process-worm.js";
import {
  appendPaymentEventToWormEffect,
  appendInferenceCallToWormEffect,
  appendInferenceResultToWormEffect,
  appendWebEventToWormEffect,
  wormInputFromPanguardDeny,
} from "./sinks.js";

describe("process WORM in a host", () => {
  const saved = { ...process.env };
  afterEach(async () => {
    vi.restoreAllMocks();
    await Effect.runPromise(resetProcessWormForTests());
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  const append = (metadata: Record<string, unknown> = {}) =>
    Effect.runPromise(
      appendProcessWormEffect({
        type: "PAYMENT_TEST" as never,
        timestamp: "2026-12-30T00:00:00.000Z",
        sessionId: "s",
        metadata,
      })
    );
  const start = (env: Record<string, string> = {}) => {
    delete process.env.CLAWQL_WORM_ENABLED;
    Object.assign(process.env, {
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      ...env,
    });
    return Effect.runPromise(
      bootProcessWormFromEnvEffect(process.env, {
        orgCrypto: { hasExistingEncryptedEntries: () => false },
      })
    );
  };

  it("counts and prints an entry when the trail is not running", async () => {
    const print = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    delete process.env.CLAWQL_WORM_ENABLED;
    const before = getProcessWormAppendFailureCount();
    expect(await append()).toBeNull();
    expect(await append()).toBeNull();
    expect(getProcessWormAppendFailureCount()).toBe(before + 2);
    const lines = print.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes("is not running in this process"))).toHaveLength(1);

    process.env.CLAWQL_WORM_ENABLED = "0";
    await append();
    expect(getProcessWormAppendFailureCount()).toBe(before + 2);
  });

  it("is one trail for every copy of the package in the process", async () => {
    await start();
    vi.resetModules();
    const copy = await import("./process-worm.js");
    expect(copy.appendProcessWormEffect).not.toBe(appendProcessWormEffect);
    expect(copy.getProcessWormService()).toBe(getProcessWormService());
  });

  it("adds the company of the request, unless the entry names one", async () => {
    await start();
    setProcessWormCompany(() => "org-request");
    expect((await append())?.metadata?.orgId).toBe("org-request");
    expect((await append({ orgId: "org-entry" }))?.metadata?.orgId).toBe("org-entry");
  });

  it("saves a hosted entry without a company, but not its personal fields", async () => {
    await start({
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      NODE_ENV: "production",
      CLAWQL_ENV: "production",
    });
    const entry = await append({ source: "payments", summary: "Dana paid", correlationId: "c" });
    expect(entry?.metadata).toMatchObject({ category: "no_company", correlationId: "c" });
    expect(JSON.stringify(entry)).not.toContain("Dana");
  });
});

describe("process WORM boot + append", () => {
  afterEach(async () => {
    await Effect.runPromise(resetProcessWormForTests());
    process.env.CLAWQL_WORM_ENABLED = "0";
    delete process.env.CLAWQL_WORM_LOCAL;
    delete process.env.CLAWQL_WORM_REMOTE;
    delete process.env.CLAWQL_WORM_SESSION_ID;
    delete process.env.CLAWQL_WORM_TEE;
    delete process.env.CLAWQL_WORM_TEE_PLATFORM;
    delete process.env.CLAWQL_WORM_TEE_EPHEMERAL;
    delete process.env.CLAWQL_WORM_REQUIRED;
    delete process.env.CLAWQL_TIER;
  });

  it("no-ops when CLAWQL_WORM_ENABLED=0", async () => {
    process.env.CLAWQL_WORM_ENABLED = "0";
    const svc = await bootProcessWormFromEnv();
    expect(svc).toBeNull();
    expect(await Effect.runPromise(processWormBootState())).toBe("disabled");
    const entry = await Effect.runPromise(
      appendProcessWormEffect({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "s",
      })
    );
    expect(entry).toBeNull();
  });

  it("boots memory dual-ack and appends hash-chained entries", async () => {
    process.env.CLAWQL_WORM_ENABLED = "1";
    process.env.CLAWQL_WORM_LOCAL = "memory";
    process.env.CLAWQL_WORM_REMOTE = "memory";
    process.env.CLAWQL_WORM_SESSION_ID = "sess-wire";
    process.env.CLAWQL_WORM_RECONCILE_MS = "0";

    const svc = await Effect.runPromise(bootProcessWormFromEnvEffect());
    expect(svc).not.toBeNull();

    const fixed = await Effect.runPromise(svc!.query({ type: "WORM_DIALECT_FIXED" }));
    expect(fixed).toHaveLength(1);
    expect(fixed[0]?.chainIndex).toBe(0);
    expect(fixed[0]?.metadata?.appendedVia).toBe("process");

    const a = await Effect.runPromise(
      appendProcessWormEffect({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "",
      })
    );
    expect(a?.chainIndex).toBe(1);
    expect(a?.sessionId).toBe("sess-wire");
    expect(a?.metadata?.appendedVia).toBe("process");

    const deny = await Effect.runPromise(
      Effect.gen(function* () {
        const input = yield* wormInputFromPanguardDeny({ toolName: "execute" });
        return yield* appendProcessWormEffect(input);
      })
    );
    expect(deny?.type).toBe("PANGUARD_DENY");
    expect(deny?.chainIndex).toBe(2);
    expect(deny?.prevHash).toBe(a!.hash);

    const web = await Effect.runPromise(
      appendWebEventToWormEffect({
        type: "WEB_SEARCH",
        ts: new Date().toISOString(),
        provider: "tavily",
        query: "clawql",
        ok: true,
      })
    );
    expect(web?.type).toBe("WEB_SEARCH");
    expect(web?.metadata?.source).toBe("web");

    const pay = await Effect.runPromise(
      appendPaymentEventToWormEffect({
        ts: new Date().toISOString(),
        category: "payment",
        action: "X402_PAYMENT_RECEIVED",
        summary: "test",
        payload: { tenant_id: "t1" },
      })
    );
    expect(pay?.type).toBe("X402_PAYMENT_RECEIVED");

    const infCall = await Effect.runPromise(
      appendInferenceCallToWormEffect({
        correlationId: "inf-1",
        modelId: "openai/gpt-4o",
        virtualKeyId: "vk1",
        messageCount: 2,
      })
    );
    expect(infCall?.type).toBe("INFERENCE_CALL");

    const infResult = await Effect.runPromise(
      appendInferenceResultToWormEffect({
        correlationId: "inf-1",
        modelId: "openai/gpt-4o",
        ok: true,
        inputTokens: 10,
        outputTokens: 5,
      })
    );
    expect(infResult?.type).toBe("INFERENCE_RESULT");

    const verify = await Effect.runPromise(svc!.verify());
    expect(verify.valid).toBe(true);
  });

  it("appends teeSignature when CLAWQL_WORM_TEE=1", async () => {
    process.env.CLAWQL_WORM_ENABLED = "1";
    process.env.CLAWQL_WORM_LOCAL = "memory";
    process.env.CLAWQL_WORM_REMOTE = "memory";
    process.env.CLAWQL_WORM_RECONCILE_MS = "0";
    process.env.CLAWQL_WORM_TEE = "1";
    process.env.CLAWQL_WORM_TEE_EPHEMERAL = "1";

    const svc = await Effect.runPromise(bootProcessWormFromEnvEffect());
    expect(svc).not.toBeNull();

    const entry = await Effect.runPromise(
      appendProcessWormEffect({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "tee-env",
      })
    );
    expect(entry?.teeSignature).toBeTruthy();
  });

  it("refuses append when CLAWQL_WORM_REQUIRED and trail not ready", async () => {
    process.env.CLAWQL_WORM_ENABLED = "0";
    process.env.CLAWQL_WORM_REQUIRED = "1";
    await bootProcessWormFromEnv();
    let reason = "";
    await Effect.runPromise(
      appendProcessWormEffect({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "req",
      }).pipe(
        Effect.catch((err) => {
          reason = err.reason;
          return Effect.succeed(null);
        })
      )
    );
    expect(reason).toMatch(/required/i);
    delete process.env.CLAWQL_WORM_REQUIRED;
  });
});

describe("AuditError message", () => {
  it("exposes the reason on message so boot logs are not blank", () => {
    const err = new AuditError({
      reason: "Postgres schema init failed",
      cause: new Error("permission denied for schema public"),
    });
    expect(err.message).toBe("Postgres schema init failed");
    expect(auditFailureText(err)).toBe(
      "Postgres schema init failed: permission denied for schema public"
    );
  });
});

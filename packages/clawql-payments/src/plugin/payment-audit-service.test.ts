import {
  AuditService,
  AuditTestLayer,
  getDefaultAuditRingBuffer,
  resetDefaultAuditRingBufferForTests,
} from "clawql-core";
import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "clawql-audit";
import { Effect, Result, Layer } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAccountDeletedEntry,
  buildX402PaymentReceivedEntry,
  type PaymentWormEntry,
} from "../audit/events.js";
import { PaymentAuditService, paymentAuditLiveLayer } from "./payment-audit-service.js";
import { lokiPushLiveLayer } from "../audit/loki.js";
import { PaymentError } from "../errors/payment-errors.js";

describe("PaymentAuditService", () => {
  afterEach(() => {
    resetDefaultAuditRingBufferForTests();
  });

  it("append persists via Effect layer", async () => {
    const env = {
      ...process.env,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    };
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "t1",
      amountUsdc: 0.001,
      resource: "tool:search",
      correlationId: "c1",
    });
    const program = Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      const record = yield* audit.append(entry);
      expect(record.seq).toBeGreaterThan(0);
    });

    await Effect.runPromise(
      program.pipe(
        Effect.provide(paymentAuditLiveLayer(env)),
        Effect.provide(lokiPushLiveLayer(env)),
        Effect.provide(AuditTestLayer)
      )
    );
  });

  it("appendEntry mirrors into AuditService (isolated test layer)", async () => {
    const env = {
      ...process.env,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    };
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "t1",
      amountUsdc: 0.002,
      resource: "tool:execute",
      correlationId: "c-mirror",
    });
    const listed = await Effect.runPromise(
      Effect.gen(function* () {
        const paymentAudit = yield* PaymentAuditService;
        yield* paymentAudit.appendEntry(entry);
        const clawqlAudit = yield* AuditService;
        return yield* clawqlAudit.list(5);
      }).pipe(
        Effect.provide(paymentAuditLiveLayer(env)),
        Effect.provide(lokiPushLiveLayer(env)),
        Effect.provide(AuditTestLayer)
      )
    );
    expect(listed.entries.some((e) => e.correlationId === "c-mirror")).toBe(true);
    expect(getDefaultAuditRingBuffer().list(5).entries).toHaveLength(0);
  });

  it("prints an entry that could not be saved, because callers may continue", async () => {
    const notAFolder = join(mkdtempSync(join(tmpdir(), "clawql-payment-audit-")), "file");
    writeFileSync(notAFolder, "");
    const env = { CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl", CLAWQL_HOME: notAFolder };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const audit = yield* PaymentAuditService;
          return yield* audit.appendEntry(
            buildX402PaymentReceivedEntry({ tenantId: "t1", amountUsdc: 1, resource: "tool:x" })
          );
        }).pipe(
          Effect.provide(paymentAuditLiveLayer(env)),
          Effect.provide(lokiPushLiveLayer(env)),
          Effect.provide(AuditTestLayer),
          Effect.result
        )
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(errors).toHaveBeenCalledWith(
        expect.stringMatching(/X402_PAYMENT_RECEIVED entry was not saved: ENOTDIR/)
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("maps store failures to PaymentError", async () => {
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "t1",
      amountUsdc: 0.001,
      resource: "tool:search",
      correlationId: "c1",
    });
    const broken = PaymentAuditService.of({
      store: {
        append: async () => {
          throw new Error("disk full");
        },
        list: async () => [],
        listRecords: async () => [],
        verify: async () => ({ ok: true, records: 0, head_hash: "0".repeat(64), issues: [] }),
        reset: async () => undefined,
      },
      append: (entry) =>
        Effect.tryPromise({
          try: () => broken.store.append(entry),
          catch: (cause) => new PaymentError({ reason: "append failed", cause }),
        }),
      appendEntry: (entry) =>
        Effect.tryPromise({
          try: () => broken.store.append(entry),
          catch: (cause) => new PaymentError({ reason: "append failed", cause }),
        }),
      list: () => Effect.succeed([]),
      verify: () => Effect.succeed({ ok: true, records: 0, head_hash: "0".repeat(64), issues: [] }),
      reset: () => Effect.void,
    });

    const program = Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      yield* audit.append(entry);
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(Layer.succeed(PaymentAuditService, broken)), Effect.result)
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(PaymentError);
    }
  });
});

describe("copy of payment entries in WORM", () => {
  const saved = { ...process.env };
  afterEach(async () => {
    await Effect.runPromise(resetProcessWormForTests());
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  async function appendWith(entry: PaymentWormEntry, env: Record<string, string>) {
    Object.assign(process.env, { CLAWQL_WORM_LOCAL: "memory", CLAWQL_WORM_RECONCILE_MS: "0" });
    delete process.env.CLAWQL_WORM_ENABLED;
    const trail = await Effect.runPromise(
      bootProcessWormFromEnvEffect(process.env, {
        orgCrypto: { hasExistingEncryptedEntries: () => false },
      })
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* PaymentAuditService).appendEntry(entry);
      }).pipe(
        Effect.provide(paymentAuditLiveLayer({ ...process.env, ...env })),
        Effect.provide(lokiPushLiveLayer(process.env)),
        Effect.provide(AuditTestLayer),
        Effect.result
      )
    );
    const rows = await Effect.runPromise(trail!.query({ type: entry.action }));
    return { result, rows };
  }

  it("is made even when the payments log refuses the entry, and the caller gets that error", async () => {
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "t1",
      amountUsdc: 1,
      resource: "tool:search",
    });
    const { result, rows } = await appendWith(entry, {
      CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl",
      // A file cannot be a folder, so the log cannot be written.
      CLAWQL_HOME: "/dev/null/home",
    });
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      reason: "payment audit append failed",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ source: "payments", summary: entry.summary });
  });

  it("names the company only when the entry does, and a hosted trail saves both", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.NODE_ENV = "production";
    process.env.CLAWQL_ENV = "production";
    const entry = buildAccountDeletedEntry({
      deletionJobId: "job-1",
      orgCount: 1,
      stripeCustomerCount: 0,
      supabaseSubjectCount: 1,
      correlationId: "job-1",
    });
    const { result, rows } = await appendWith(entry, { CLAWQL_PAYMENTS_AUDIT_STORE: "memory" });
    expect(Result.isSuccess(result)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ category: "no_company", correlationId: "job-1" });
    expect(rows[0]!.metadata).not.toHaveProperty("payload");
    expect(rows[0]!.metadata).not.toHaveProperty("orgId");
  });

  it("keeps the company a payment entry names", async () => {
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "t1",
      amountUsdc: 1,
      resource: "tool:search",
      orgId: "org-pay",
      correlationId: "pay-1",
    });
    const { result, rows } = await appendWith(entry, { CLAWQL_PAYMENTS_AUDIT_STORE: "memory" });
    expect(Result.isSuccess(result)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata?.orgId).toBe("org-pay");
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPayoutFailedEntry } from "./events.js";
import { JsonlPaymentAuditStore } from "./jsonl-store.js";
import { isPaymentAuditLokiPushEnabled } from "./store.js";

describe("JsonlPaymentAuditStore", () => {
  it("lists what another process has written since", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-jsonl-"));
    try {
      const open = () =>
        new JsonlPaymentAuditStore(join(dir, "audit.jsonl"), join(dir, "meta.json"), false);
      const [one, other] = [open(), open()];
      const entry = buildPayoutFailedEntry({ tenantId: "t", reason: "test" });
      await one.append(entry);
      expect(await one.list()).toHaveLength(1);
      await other.append(entry);
      expect(await one.list()).toHaveLength(2);
      expect((await one.verify()).ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("isPaymentAuditLokiPushEnabled", () => {
  it("defaults on when Loki URL is set", () => {
    expect(
      isPaymentAuditLokiPushEnabled({
        CLAWQL_LOKI_PUSH_URL: "https://loki.example/push",
      })
    ).toBe(true);
  });

  it("respects CLAWQL_PAYMENTS_LOKI_PUSH=0", () => {
    expect(
      isPaymentAuditLokiPushEnabled({
        CLAWQL_LOKI_PUSH_URL: "https://loki.example/push",
        CLAWQL_PAYMENTS_LOKI_PUSH: "0",
      })
    ).toBe(false);
  });

  it("respects global CLAWQL_ENABLE_LOKI_PUSH=0", () => {
    expect(
      isPaymentAuditLokiPushEnabled({
        CLAWQL_LOKI_PUSH_URL: "https://loki.example/push",
        CLAWQL_ENABLE_LOKI_PUSH: "0",
      })
    ).toBe(false);
  });
});

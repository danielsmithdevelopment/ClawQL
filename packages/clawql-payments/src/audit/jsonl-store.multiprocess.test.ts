/**
 * The payments audit log file with several real processes writing to it, with
 * processes killed at random moments, and with a half-written last line.
 */
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  appendFromManyProcesses,
  appendWithRandomKills,
} from "../../../../scripts/testing/audit-append/run.mjs";
import { buildStripeInvoicePaidEntry } from "./events.js";
import { createJsonlPaymentAuditStore } from "./jsonl-store.js";

const script = fileURLToPath(
  new URL("../../testdata/payments-audit-append-worker.ts", import.meta.url)
);

function newLog() {
  const home = mkdtempSync(join(tmpdir(), "clawql-payments-audit-"));
  const env = { CLAWQL_HOME: home, CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl" };
  const path = join(home, "Payments", "audit.jsonl");
  const store = createJsonlPaymentAuditStore(env);
  const savedIds = async () => (await store.list(1_000_000)).map((e) => e.payload.tenant_id);
  return { env, path, store, savedIds };
}

const entry = (tenantId: string) => buildStripeInvoicePaidEntry({ tenantId, amountUsd: 1 });

describe("payments audit log file with several processes", () => {
  it("saves every entry when processes start together on an empty log", async () => {
    const { env, store, savedIds } = newLog();
    const { saved, failed } = await appendFromManyProcesses({
      script,
      env,
      workers: 6,
      perWorker: 40,
    });
    expect(failed).toEqual([]);
    expect(saved).toHaveLength(240);
    expect((await savedIds()).sort()).toEqual([...saved].sort());
    expect(await store.verify()).toMatchObject({ ok: true, records: 240 });
  }, 120_000);

  it("keeps every reported entry, and keeps accepting new ones, when processes are killed", async () => {
    const { env, store, savedIds } = newLog();
    const { saved, failed } = await appendWithRandomKills({ script, env, workers: 4, kills: 25 });
    expect(failed).toEqual([]);
    const stored = await savedIds();
    expect(new Set(stored).size).toBe(stored.length);
    expect(saved.filter((id) => !stored.includes(id))).toEqual([]);
    await store.append(entry("after-kills"));
    expect(await store.verify()).toMatchObject({ ok: true, records: stored.length + 1 });
  }, 180_000);

  it("keeps accepting entries after a half-written line, and reports that line", async () => {
    const { path, store, savedIds } = newLog();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await store.append(entry("one"));
      appendFileSync(path, '{"seq":2,"prev_ha');
      const before = readFileSync(path, "utf8");
      await store.append(entry("two"));
      expect(readFileSync(path, "utf8").startsWith(before)).toBe(true);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("cannot be read"));
    } finally {
      errors.mockRestore();
    }
    expect(await savedIds()).toEqual(["one", "two"]);
    expect(await store.verify()).toMatchObject({
      ok: false,
      issues: [{ seq: 2, reason: expect.stringContaining("only partly written") }],
    });
  });

  it("still fails the check after an entry was edited or the newest was removed", async () => {
    for (const damage of [
      (lines: string[]) => lines.map((line, i) => (i === 1 ? line.replace("two", "2") : line)),
      (lines: string[]) => lines.slice(0, 2),
    ]) {
      const { path, store } = newLog();
      for (const id of ["one", "two", "three"]) await store.append(entry(id));
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      writeFileSync(path, `${damage(lines).join("\n")}\n`);
      await store.append(entry("four"));
      await store.append(entry("five"));
      expect((await store.verify()).ok).toBe(false);
    }
  });

  it("sees entries that another process saved", async () => {
    const { env, store, savedIds } = newLog();
    await store.append(entry("mine"));
    await savedIds();
    await appendFromManyProcesses({ script, env, workers: 1, perWorker: 1 });
    expect(await savedIds()).toEqual(["mine", "w0-0"]);
  }, 30_000);
});

import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listFailedStripeWebhookEvents, recordStripeWebhookFailure } from "clawql-payments";
import { expect, it } from "vitest";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

it("keeps the reason for a dismissed Stripe event in the audit log", async () => {
  const home = await mkdtemp(join(tmpdir(), "dismiss-cli-"));
  const env = { ...process.env, CLAWQL_HOME: home, CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl" };
  const payments = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", CLI, "payments", ...args], {
      encoding: "utf8",
      env,
    });
  try {
    await recordStripeWebhookFailure("evt_1", env);
    const dismiss = ["stripe", "webhook", "dismiss", "evt_1"];
    expect(payments(...dismiss)).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("Usage"),
    });
    expect(await listFailedStripeWebhookEvents(env)).toEqual(["evt_1"]);

    const reason = "test customer, deleted on purpose";
    const done = payments(...dismiss, "--reason", reason, "--principal", "operator:me");
    expect(done.status).toBe(0);
    expect(
      done.stderr
        .replace(/\[clawql-audit\] process WORM backends:[^\n]*\n/g, "")
        .replace(/\[clawql\] process WORM ready[^\n]*\n/g, "")
        .replace(/\(node:\d+\) ExperimentalWarning:[^\n]*\n/g, "")
        .replace(/\(Use `node --trace-warnings[^`]*`[^\n]*\n/g, "")
    ).toBe("");
    expect(await listFailedStripeWebhookEvents(env)).toEqual([]);
    const { entries } = JSON.parse(payments("audit", "--json").stdout) as {
      entries: { action: string; payload: { reason: string } }[];
    };
    expect(entries.map((entry) => [entry.action, entry.payload.reason])).toEqual([
      ["STRIPE_WEBHOOK_DISMISSED", `operator=operator:me action=dismiss reason=${reason}`],
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

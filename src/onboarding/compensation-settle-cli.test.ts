import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

it("settles a cash-out of an earlier version from the command line", async () => {
  const home = await mkdtemp(join(tmpdir(), "settle-cli-"));
  try {
    const fileOf = (actionId: string) =>
      join(home, "Payments", "pending-actions", `${actionId}.json`);
    const file = fileOf("old-1");
    await mkdir(join(file, ".."), { recursive: true });
    const stageOld = (actionId: string) =>
      writeFile(
        fileOf(actionId),
        JSON.stringify({
          actionId,
          confirmationCode: "abc123",
          tool: "agent_compensation_cashout_stage",
          kind: "cashout",
          classification: "financial",
          args: { amountUsd: 20, source: "credits", destination: "bank" },
          agentId: "agent",
          tenantId: "default",
          createdAt: "2026-12-01T00:00:00.000Z",
          expiresAt: "2026-12-01T01:00:00.000Z",
          status: "pending",
        })
      );
    await stageOld("old-1");
    await stageOld("old-2");
    const settle = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", CLI, "payments", "compensation", "settle", ...args],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            STRIPE_SECRET_KEY: "",
            CLAWQL_HOME: home,
            CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
          },
        }
      );
    const list = settle();
    expect(list.stdout).toMatch(/old-1 .*\$20\.00 .*may have been tried/);
    expect(settle("--json").stdout).not.toContain("abc123");

    const decision = ["--action-id", "old-1", "--outcome", "not-paid"];
    expect(settle(...decision)).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("Usage"),
    });
    const reason = ["--reason", "not in the Stripe dashboard"];
    expect(settle(...decision, ...reason)).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("say so with --balance-taken yes|no"),
    });
    const done = settle(...decision, ...reason, "--balance-taken", "no");
    expect([done.status, done.stdout]).toEqual([0, expect.stringContaining("as not paid")]);
    expect(done.stdout).toContain("Please note: could not be checked");
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ status: "expired" });

    // There is no Stripe key here, so nobody can look the transfer up.
    const paid = ["--action-id", "old-2", "--outcome", "paid", "--balance-taken", "yes"];
    const { stdout } = settle(...paid, "--payout-id", "tr_9", "--reason", "seen in the dashboard");
    expect(stdout).toContain("Settled old-2 as paid (tr_9)");
    expect(stdout).toContain("Please note: could not be checked");
    expect(stdout).toContain("$20.00, uses the current credit rate");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

it("lists the command that writes missing audit entries, without the confirmation code", async () => {
  // A home folder can have a space and a quote in its name.
  const home = await mkdtemp(join(tmpdir(), "settle o'cli-"));
  const env = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_COMPENSATION_ENABLED: "1",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  };
  const run = (command: string) =>
    spawnSync("sh", ["-c", `clawql() { "$NODE" --import tsx "$CLI" "$@"; }; ${command}`], {
      encoding: "utf8",
      env: { ...env, NODE: process.execPath, CLI },
    });
  try {
    const file = join(home, "Payments", "pending-actions", "done-1.json");
    await mkdir(join(file, ".."), { recursive: true });
    const action = {
      actionId: "done-1",
      confirmationCode: "abc123",
      tool: "agent_compensation_cashout_stage",
      kind: "cashout",
      classification: "financial",
      args: { amountUsd: 20, source: "credits", destination: "bank" },
      agentId: "agent",
      tenantId: "default",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-01T01:00:00.000Z",
      status: "executed",
      stepsAreSaved: true,
      execution: { attempt: 1 },
      result: { agentId: "agent", payout: { id: "tr_1" } },
      auditMissing: [
        {
          ts: "2026-12-01T00:00:00.000Z",
          category: "payment",
          action: "COMPENSATION_CASHOUT_COMPLETED",
          summary: "test",
          payload: { provider: "compensation", tenant_id: "default", resource: "tr_1" },
        },
      ],
    };
    await writeFile(file, JSON.stringify(action, null, 2));
    const list = run("clawql payments compensation settle");
    expect(list.stdout).not.toContain("abc123");
    const command = /To write them: (.*)/.exec(list.stdout)![1]!;
    expect(run(command)).toMatchObject({ status: 0, stdout: expect.stringContaining("tr_1") });
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("auditMissing");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

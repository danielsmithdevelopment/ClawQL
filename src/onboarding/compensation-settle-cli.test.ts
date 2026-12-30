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
    const file = join(home, "Payments", "pending-actions", "old-1.json");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        actionId: "old-1",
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
    const settle = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", CLI, "payments", "compensation", "settle", ...args],
        {
          encoding: "utf8",
          env: { ...process.env, CLAWQL_HOME: home, CLAWQL_PAYMENTS_AUDIT_STORE: "memory" },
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
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ status: "expired" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

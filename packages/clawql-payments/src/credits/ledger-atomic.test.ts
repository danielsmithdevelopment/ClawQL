/**
 * Credits ledger durable IO: atomic writes + fail-closed corrupt reads.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendCreditEntry, getCreditAccount, resolveCreditsLedgerPath } from "./ledger.js";
import { resolveCreditsLedgerDir } from "../config/paths.js";

describe("credits ledger atomic IO", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function tempEnv(): Promise<NodeJS.ProcessEnv> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-ledger-"));
    dirs.push(dir);
    return { ...process.env, CLAWQL_HOME: dir };
  }

  function balancePath(env: NodeJS.ProcessEnv, tenantId: string): string {
    return join(resolveCreditsLedgerDir(env), `${tenantId}.json`);
  }

  it("persists grants via atomic write and reloads them", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      {
        tenantId: "t1",
        kind: "topup_settled",
        deltaCents: 500,
        note: "test topup",
      },
      env
    );
    const account = await getCreditAccount("t1", env);
    expect(account.balanceCents).toBe(500);
    expect(account.entries).toHaveLength(1);
    const raw = await readFile(balancePath(env, "t1"), "utf8");
    expect(raw).toContain("t1");
    expect(raw).not.toContain('"entries"');
    expect(raw.trimEnd().endsWith("}")).toBe(true);
    const history = await readFile(join(resolveCreditsLedgerDir(env), "t1.history.json"), "utf8");
    expect(history).toContain("test topup");
  });

  it("fails closed on a corrupt tenant balance", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      {
        tenantId: "t-keep",
        kind: "topup_settled",
        deltaCents: 1000,
      },
      env
    );
    const path = balancePath(env, "t-keep");
    await writeFile(path, '{"tenantId":', "utf8");

    await expect(getCreditAccount("t-keep", env)).rejects.toThrow(/corrupt/i);

    await expect(
      appendCreditEntry(
        {
          tenantId: "t-keep",
          kind: "topup_settled",
          deltaCents: 1,
        },
        env
      )
    ).rejects.toThrow(/corrupt/i);

    expect(await readFile(path, "utf8")).toBe('{"tenantId":');
    await appendCreditEntry(
      {
        tenantId: "t-new",
        kind: "topup_settled",
        deltaCents: 1,
      },
      env
    );
    expect((await getCreditAccount("t-new", env)).balanceCents).toBe(1);
  });

  it("reads a legacy shared ledger and then stores that tenant alone", async () => {
    const env = await tempEnv();
    await mkdir(join(env.CLAWQL_HOME!, "Payments"), { recursive: true });
    await writeFile(
      resolveCreditsLedgerPath(env),
      JSON.stringify({
        accounts: {
          legacy: {
            tenantId: "legacy",
            balanceCents: 250,
            updatedAt: "2026-01-01T00:00:00.000Z",
            grants: [
              {
                id: "grant_legacy",
                source: "topup",
                balanceCents: 250,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            holds: [],
            entries: [],
          },
        },
      }),
      "utf8"
    );
    expect((await getCreditAccount("legacy", env)).balanceCents).toBe(250);
    const raw = await readFile(balancePath(env, "legacy"), "utf8");
    expect(raw).toContain("legacy");
    expect(raw).not.toContain("entries");
  });

  it("charges 50 tenants at once", async () => {
    const env = await tempEnv();
    const tenants = Array.from({ length: 50 }, (_, index) => `org_${index}`);
    await Promise.all(
      tenants.map((tenantId) =>
        appendCreditEntry({ tenantId, kind: "topup_settled", deltaCents: 100 }, env)
      )
    );
    await Promise.all(
      tenants.map((tenantId) =>
        appendCreditEntry({ tenantId, kind: "debit", deltaCents: -40 }, env)
      )
    );
    const balances = await Promise.all(
      tenants.map(async (tenantId) => (await getCreditAccount(tenantId, env)).balanceCents)
    );
    expect(balances).toEqual(Array.from({ length: 50 }, () => 60));
  });
});

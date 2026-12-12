/**
 * Credits ledger durable IO: atomic writes + fail-closed corrupt reads.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendCreditEntry,
  getCreditAccount,
  resolveCreditsLedgerPath,
} from "./ledger.js";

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
    const path = resolveCreditsLedgerPath(env);
    const raw = await readFile(path, "utf8");
    expect(raw).toContain("t1");
    expect(raw.trimEnd().endsWith("}")).toBe(true);
  });

  it("fails closed on corrupt ledger (does not treat as empty / wipe)", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      {
        tenantId: "t-keep",
        kind: "topup_settled",
        deltaCents: 1000,
      },
      env
    );
    const path = resolveCreditsLedgerPath(env);
    const before = await readFile(path, "utf8");
    expect(before).toContain("t-keep");

    await writeFile(path, '{"accounts":', "utf8");

    await expect(getCreditAccount("t-keep", env)).rejects.toThrow(/corrupt/i);

    await expect(
      appendCreditEntry(
        {
          tenantId: "t-new",
          kind: "topup_settled",
          deltaCents: 1,
        },
        env
      )
    ).rejects.toThrow(/corrupt/i);

    expect(await readFile(path, "utf8")).toBe('{"accounts":');
  });
});

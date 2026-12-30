import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sealHashChainRecord, verifyHashChain } from "../hash-chain/index.js";
import {
  appendToAuditFile,
  missingSavedHead,
  readAuditFile,
  withAuditFileLock,
  type AuditFileHead,
} from "./audit-file.js";

const sealTestRecord = (head: AuditFileHead, id: string) =>
  sealHashChainRecord({ id }, head.seq + 1, head.hash);

const holderScript = fileURLToPath(
  new URL("../../testdata/audit-file-lock-holder.ts", import.meta.url)
);

let path = "";
let headPath = "";
let printed: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "clawql-audit-file-"));
  path = join(dir, "audit.jsonl");
  headPath = join(dir, "audit.meta.json");
  printed = [];
  vi.spyOn(console, "error").mockImplementation((line) => void printed.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

const append = (id: string, timeoutMs?: number) =>
  appendToAuditFile({ path, headPath, timeoutMs, seal: (head) => sealTestRecord(head, id) });
const text = () => readFileSync(path, "utf8");
const ids = async () =>
  (await readAuditFile(path)).records.map((r) => (r as unknown as { id: string }).id);
const chain = async () =>
  verifyHashChain(
    (await readAuditFile(path)).records as unknown as Parameters<typeof verifyHashChain>[0],
    { requireGenesis: true }
  );

describe("appending after an interrupted write", () => {
  it("keeps a half-written last line, reports it, and continues the chain", async () => {
    await append("one");
    await append("two");
    const before = `${text()}{"id":"half","seq":3,"prev_h`;
    writeFileSync(path, before);

    await append("three");
    expect(text().startsWith(`${before}\n`)).toBe(true);
    expect(printed.join()).toContain("cannot be read");
    expect(await ids()).toEqual(["one", "two", "three"]);
    expect((await readAuditFile(path)).unreadable).toEqual([3]);
    expect(await chain()).toMatchObject({ ok: true, records: 3 });

    printed = [];
    await append("four");
    expect(printed).toEqual([]);
    expect((await readAuditFile(path)).unreadable).toEqual([3]);
  });

  it("continues from an entry that is complete except for its newline", async () => {
    await append("one");
    await append("two");
    writeFileSync(path, text().trimEnd());
    await append("three");
    expect(await ids()).toEqual(["one", "two", "three"]);
    expect((await readAuditFile(path)).unreadable).toEqual([]);
    expect((await chain()).ok).toBe(true);
    expect(printed).toEqual([]);
  });

  it("starts at the first entry when nothing in the file can be read", async () => {
    writeFileSync(path, '{"id":"hal');
    expect(await append("one")).toMatchObject({ seq: 1 });
    expect(await readAuditFile(path)).toMatchObject({ unreadable: [1] });
  });

  it("finds the newest entry behind a line longer than one read", async () => {
    await append("one");
    await append("x".repeat(200_000));
    writeFileSync(path, `${text()}${"é".repeat(100_000)}`);
    expect(await append("three")).toMatchObject({ seq: 3 });
    expect((await chain()).ok).toBe(true);
  });
});

describe("the head file beside a log", () => {
  const missing = async () => missingSavedHead(headPath, (await readAuditFile(path)).records);

  it("is never what the chain continues from", async () => {
    for (const id of ["one", "two", "three"]) await append(id);
    for (const stale of ["", "{", JSON.stringify({ seq: 1, last_hash: "0" })]) {
      writeFileSync(headPath, stale);
      await append("next");
    }
    writeFileSync(headPath, JSON.stringify({ seq: 1, last_hash: "0".repeat(64) }));
    await append("last");
    expect(await chain()).toMatchObject({ ok: true, records: 7 });
  });

  it("catches up after a kill left it behind", async () => {
    await append("one");
    const behind = readFileSync(headPath, "utf8");
    await append("two");
    writeFileSync(headPath, behind);
    expect(await missing()).toBeNull();
    await append("three");
    expect(JSON.parse(readFileSync(headPath, "utf8"))).toMatchObject({ seq: 3 });
  });

  it("keeps showing that the newest entries were removed, however long the log grows", async () => {
    for (const id of ["one", "two", "three"]) await append(id);
    writeFileSync(path, `${text().split("\n")[0]}\n`);
    expect(await missing()).toMatchObject({ seq: 3 });
    for (let i = 0; i < 5; i += 1) await append(`later-${i}`);
    expect((await chain()).ok).toBe(true);
    expect(await missing()).toMatchObject({ seq: 3 });
  });
});

describe("the lock", () => {
  async function startHolder() {
    const child = spawn(process.execPath, ["--import", "tsx", holderScript, path], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe("held");
    return { child, nextLine: async () => (await lines.next()).value as string };
  }

  it("is free as soon as its holder is killed", async () => {
    const { child } = await startHolder();
    const waiting = append("after-kill");
    child.kill("SIGKILL");
    await waiting;
    expect(await ids()).toEqual(["after-kill"]);
  }, 30_000);

  it("stays with a frozen holder: others fail with an error, and the chain survives", async () => {
    await append("one");
    const { child, nextLine } = await startHolder();
    child.kill("SIGSTOP");
    await expect(append("while-frozen", 300)).rejects.toThrow(/locked by another writer/);
    child.kill("SIGCONT");
    child.stdin.write("go\n");
    expect(await nextLine()).toBe("saved");
    await append("after");
    expect(await ids()).toEqual(["one", "holder", "after"]);
    expect((await chain()).ok).toBe(true);
  }, 30_000);

  it("stops waiting when the caller gives up", async () => {
    await withAuditFileLock(path, async () => {
      const signal = AbortSignal.timeout(50);
      await expect(withAuditFileLock(path, async () => "in", { signal })).rejects.toThrow();
    });
    await append("one");
  });

  it("does not save an entry whose caller gave up before it was written", async () => {
    const caller = new AbortController();
    const late = appendToAuditFile({
      path,
      signal: caller.signal,
      findExisting: async () => {
        caller.abort();
        return null;
      },
      seal: (head) => sealTestRecord(head, "late"),
    });
    await expect(late).rejects.toThrow();
    await append("one");
    expect(await ids()).toEqual(["one"]);
  });

  it("queues callers of one process and saves all of them", async () => {
    await Promise.all(Array.from({ length: 40 }, (_, i) => append(`e${i}`)));
    expect(new Set(await ids()).size).toBe(40);
    expect((await chain()).ok).toBe(true);
  });
});

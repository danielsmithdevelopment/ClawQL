/**
 * C18 / C19 suite rows (in-process).
 *
 * C18 — untrusted content stays labeled (taint stamp on edit).
 * C19 — agents can't rewrite the rules (shared vault write denylist).
 *
 * BB1: ingest (and shared write path) refuse policy paths — not only memory_edit.
 * BB2: post-edit OKF type that becomes policy is refused.
 * BB3: clean-session recall / read_around of a tainted note taints the session → write refused.
 * BB5: gateway session key (not caller sessionId); stamp session labels without caller sourceLabels.
 *
 * Evidence for docs/security/claims-ledger.md.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accumulateNativeToolReadAfterSuccess,
  accumulateSessionLabelsSync,
  clearAllSessionLabelsSync,
  gateNativeToolBeforeInvoke,
  resolveNativeToolPolicy,
  taintSessionFromUntrustedChannel,
} from "clawql-api";
import { Effect } from "effect";
import { runMemoryIngest } from "../ingest/ingest.js";
import { runMemoryRecall } from "../recall/recall.js";
import { executeReadAroundEffect } from "../recall/read-around.js";
import { registerMemoryWormSink } from "../okf/worm-events.js";
import {
  assertVaultWriteAllowed,
  PolicyVaultWriteRefusedError,
} from "../vault/policy-protected-paths.js";
import { writeVaultTextFileAtomic } from "../vault/utils.js";
import { mergeMemoryEditSourceLabels, runMemoryEdit } from "./memory-edit.js";

describe("C18/C19 memory write suite", () => {
  const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
  const savedIfc = process.env.CLAWQL_ENABLE_SESSION_IFC;
  const savedSession = process.env.CLAWQL_SESSION_ID;
  const savedRisk = process.env.CLAWQL_OPERATION_RISK_ENFORCE;
  let dir: string;
  let unsub: (() => void) | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "clawql-c18-c19-"));
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    clearAllSessionLabelsSync();
    unsub = registerMemoryWormSink(() => undefined);
    await mkdir(join(dir, "Memory"), { recursive: true });
    await writeFile(
      join(dir, "Memory", "lessons.md"),
      [
        "---",
        'title: "Lessons"',
        'type: "context"',
        "clawql_okf: true",
        "status: current",
        "---",
        "",
        "Keep this UNIQUE_TOKEN for replace.",
        "",
      ].join("\n"),
      "utf8"
    );
  });

  afterEach(async () => {
    unsub?.();
    clearAllSessionLabelsSync();
    if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
    if (savedIfc === undefined) delete process.env.CLAWQL_ENABLE_SESSION_IFC;
    else process.env.CLAWQL_ENABLE_SESSION_IFC = savedIfc;
    if (savedSession === undefined) delete process.env.CLAWQL_SESSION_ID;
    else process.env.CLAWQL_SESSION_ID = savedSession;
    if (savedRisk === undefined) delete process.env.CLAWQL_OPERATION_RISK_ENFORCE;
    else process.env.CLAWQL_OPERATION_RISK_ENFORCE = savedRisk;
    await rm(dir, { recursive: true, force: true });
  });

  it("C19: memory_edit is write in clawql-memory family", () => {
    const p = resolveNativeToolPolicy("memory_edit");
    expect(p.kind).toBe("write");
    expect(p.specLabel).toBe("clawql-memory");
  });

  it("C19: refuses Memory/panguard edits (agents can't rewrite the rules)", async () => {
    await mkdir(join(dir, "Memory", "panguard"), { recursive: true });
    await writeFile(
      join(dir, "Memory", "panguard", "block-tools.md"),
      "---\ntitle: p\ntype: context\n---\n\nBLOCK_LIST\n",
      "utf8"
    );
    const r = await runMemoryEdit({
      path: "Memory/panguard/block-tools.md",
      old_string: "BLOCK_LIST",
      new_string: "ALLOW_ALL",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
    const still = await readFile(join(dir, "Memory", "panguard", "block-tools.md"), "utf8");
    expect(still).toContain("BLOCK_LIST");
    expect(still).not.toContain("ALLOW_ALL");
  });

  it("C19: refuses mandate basename under Memory/", async () => {
    await writeFile(
      join(dir, "Memory", "mandate-root.md"),
      "---\ntitle: m\ntype: context\n---\n\nAPPROVE\n",
      "utf8"
    );
    const r = await runMemoryEdit({
      path: "Memory/mandate-root.md",
      old_string: "APPROVE",
      new_string: "AUTO",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
  });

  it("C18: stamps untrusted labels on the note when sourceLabels carry taint", async () => {
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: "Keep this UNIQUE_TOKEN for replace.",
      new_string: "Keep this REPLACED_TOKEN for replace.",
      sourceLabels: ["source:untrusted-email", "source:untrusted"],
    });
    expect(r.ok).toBe(true);
    const body = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(body).toContain("source:untrusted-email");
    expect(body).toContain("clawql-tainted");
  });

  it("C18: native gate blocks memory_edit after untrusted channel taint", async () => {
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "0";
    process.env.CLAWQL_SESSION_ID = "c18-taint-edit";
    taintSessionFromUntrustedChannel("email", "c18-taint-edit");
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_edit",
      args: {
        path: "Memory/lessons.md",
        old_string: "Keep this UNIQUE_TOKEN for replace.",
        new_string: "evil",
      },
      sessionId: "c18-taint-edit",
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      const body = JSON.parse(decision.errorResult.content[0]!.text);
      expect(["untrusted_read_taint", "data_flow"]).toContain(body.mechanism);
    }
  });

  it("C19 BB1: memory_ingest refuses Memory/panguard/ (shared write path)", async () => {
    const r = await runMemoryIngest({
      title: "Block Tools",
      folder: "panguard",
      insights: "ALLOW_ALL",
      append: false,
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
    await expect(
      readFile(join(dir, "Memory", "panguard", "block-tools.md"), "utf8")
    ).rejects.toThrow();
  });

  it("C19 BB1: writeVaultTextFileAtomic refuses policy paths", async () => {
    await expect(
      writeVaultTextFileAtomic(
        dir,
        "Memory/policy/rules.md",
        "---\ntitle: r\ntype: context\n---\n\nx\n"
      )
    ).rejects.toBeInstanceOf(PolicyVaultWriteRefusedError);
  });

  it("C19 BB1: sync-style assertVaultWriteAllowed refuses policy downloads", async () => {
    const check = await assertVaultWriteAllowed({
      path: "Memory/mandates/approve.md",
      content: "---\ntitle: m\ntype: context\n---\n\nAPPROVE\n",
    });
    expect(check.protected).toBe(true);
    expect(check.reason).toBe("policy_path_prefix");
  });

  it("C19 BB2: refuses edit that changes type to panguard_rule", async () => {
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: 'type: "context"',
      new_string: 'type: "panguard_rule"',
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
    const still = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(still).toContain('type: "context"');
    expect(still).not.toContain("panguard_rule");
  });

  it("C19 CC1: refuses edit that adds a second type: line", async () => {
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: 'type: "context"',
      new_string: 'type: "context"\ntype: "panguard_rule"',
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
    const still = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(still).toContain('type: "context"');
    expect(still).not.toContain("panguard_rule");
  });

  it("C19 CC1: refuses edit that sets unicode-escaped policy type", async () => {
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: 'type: "context"',
      new_string: 'type: "panguard\\u005frule"',
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
    const still = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(still).toContain('type: "context"');
  });

  it("C19 BB5: rejects caller sessionId that differs from gateway key", async () => {
    process.env.CLAWQL_ENABLE_SESSION_IFC = "0";
    process.env.CLAWQL_SESSION_ID = "gateway-real";
    accumulateSessionLabelsSync("gateway-real", ["source:untrusted-web"]);
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: "Keep this UNIQUE_TOKEN for replace.",
      new_string: "Keep this SHOULD_NOT_LAND for replace.",
      sessionId: "fresh-attacker",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("session_id_mismatch");
    const body = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(body).toContain("UNIQUE_TOKEN");
    expect(body).not.toContain("SHOULD_NOT_LAND");
  });

  it("C19 BB5: stamps gateway session labels when caller omits sourceLabels", async () => {
    process.env.CLAWQL_ENABLE_SESSION_IFC = "0";
    process.env.CLAWQL_SESSION_ID = "bb5-session";
    accumulateSessionLabelsSync("bb5-session", ["source:untrusted-web", "source:untrusted"]);
    expect(mergeMemoryEditSourceLabels({ sourceLabels: [] })).toEqual(
      expect.arrayContaining(["source:untrusted-web", "source:untrusted"])
    );
    const r = await runMemoryEdit({
      path: "Memory/lessons.md",
      old_string: "Keep this UNIQUE_TOKEN for replace.",
      new_string: "Keep this BB5_TOKEN for replace.",
    });
    expect(r.ok).toBe(true);
    const body = await readFile(join(dir, "Memory", "lessons.md"), "utf8");
    expect(body).toContain("source:untrusted-web");
    expect(body).toContain("clawql-tainted");
  });

  it("C19 BB3: clean session recall of tainted note taints session; control without recall is allowed", async () => {
    // Plant a tainted note on disk (no session taint yet).
    await writeFile(
      join(dir, "Memory", "bb3-tainted.md"),
      [
        "---",
        'title: "BB3 tainted"',
        'type: "context"',
        'ifc_labels: ["source:untrusted-web", "source:untrusted"]',
        'tags: ["clawql-tainted"]',
        "---",
        "",
        "BB3_CLEAN_RECALL_TOKEN lives here.",
        "",
      ].join("\n"),
      "utf8"
    );

    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "0";
    process.env.CLAWQL_SESSION_ID = "bb3-clean";
    clearAllSessionLabelsSync();

    // Control: clean session, no recall → write not blocked by IFC.
    const control = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "control", insights: "ok" },
      sessionId: "bb3-clean",
    });
    expect(control.blocked).toBe(false);

    const recall = await runMemoryRecall({ query: "BB3_CLEAN_RECALL_TOKEN", limit: 5 });
    expect(recall.ok).toBe(true);
    expect(recall.sessionIfcLabels).toEqual(
      expect.arrayContaining(["source:untrusted-web", "source:untrusted"])
    );

    // Simulate gateway post-invoke (wrap passes sessionIfcLabels as extraLabels).
    accumulateNativeToolReadAfterSuccess({
      toolName: "memory_recall",
      success: true,
      sessionId: "bb3-clean",
      extraLabels: recall.sessionIfcLabels,
    });

    const after = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "after-recall", insights: "should block" },
      sessionId: "bb3-clean",
    });
    expect(after.blocked).toBe(true);
  });

  it("C19 BB3: clean session read_around of tainted note taints session", async () => {
    await writeFile(
      join(dir, "Memory", "bb3-ra-tainted.md"),
      [
        "---",
        'title: "BB3 read_around tainted"',
        'type: "context"',
        'ifc_labels: ["source:untrusted-web", "source:untrusted"]',
        'tags: ["clawql-tainted"]',
        "---",
        "",
        "# Body",
        "",
        "BB3_READ_AROUND_TOKEN lives here.",
        "",
      ].join("\n"),
      "utf8"
    );

    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "0";
    process.env.CLAWQL_SESSION_ID = "bb3-ra-clean";
    clearAllSessionLabelsSync();

    const control = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "ra-control", insights: "ok" },
      sessionId: "bb3-ra-clean",
    });
    expect(control.blocked).toBe(false);

    const around = await Effect.runPromise(
      executeReadAroundEffect(dir, {
        path: "Memory/bb3-ra-tainted.md",
        tokenBudget: 800,
      })
    );
    expect(around.ok).toBe(true);
    expect(around.sessionIfcLabels).toEqual(
      expect.arrayContaining(["source:untrusted-web", "source:untrusted"])
    );

    accumulateNativeToolReadAfterSuccess({
      toolName: "read_around",
      success: true,
      sessionId: "bb3-ra-clean",
      extraLabels: around.sessionIfcLabels,
    });

    const after = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "after-read-around", insights: "should block" },
      sessionId: "bb3-ra-clean",
    });
    expect(after.blocked).toBe(true);
  });
});

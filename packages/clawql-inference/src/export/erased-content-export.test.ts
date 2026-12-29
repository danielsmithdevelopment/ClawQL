/** Deleted content must not reach a training export, and doubt must stop the export. */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendErasureDenyRecordEffect } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createInferenceStore } from "../store/create.js";
import { buildInferenceRecord } from "../store/types.js";
import { sha256Hex } from "./manifest.js";
import { runInferenceExport } from "./run-export.js";

describe("export of deleted content", () => {
  let home = "";
  let output = "";

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-erased-"));
    output = join(home, "out.jsonl");
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  const envFor = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_INFERENCE_STORE: "jsonl",
    CLAWQL_OBSIDIAN_VAULT_PATH: "",
    CLAWQL_MANAGED_ORG_ID: "",
    CLAWQL_MANAGED_MULTI_TENANT: "",
    ...extra,
  });
  const record = async (env: NodeJS.ProcessEnv, ...contents: string[]) => {
    const store = createInferenceStore({ env })!;
    for (const content of contents) {
      await store.append(
        buildInferenceRecord({
          id: content,
          request: { messages: [{ role: "user", content }], model: "m", correlationId: content },
          response: { content: "ok", model: "m", usage: { inputTokens: 1, outputTokens: 1 } },
          provider: "p",
          model: "m",
          latencyMs: 1,
        })
      );
    }
  };
  const deny = (vault: string, content: string, env: NodeJS.ProcessEnv) =>
    Effect.runPromise(
      appendErasureDenyRecordEffect(vault, { contentHash: sha256Hex(content), pathId: "path" }, env)
    );
  const written = () =>
    access(output).then(
      () => true,
      () => false
    );

  it("leaves out what a self-hosted vault deleted", async () => {
    const env = envFor({ CLAWQL_OBSIDIAN_VAULT_PATH: home });
    await record(env, "deleted text", "kept text");
    await deny(home, "deleted text", env);
    await runInferenceExport({ output, env });
    const text = await readFile(output, "utf8");
    expect(text).toContain("kept text");
    expect(text).not.toContain("deleted text");
  });

  it("leaves out what any company on a hosted gateway deleted", async () => {
    const env = envFor({ CLAWQL_MANAGED_MULTI_TENANT: "1" });
    await record(env, "deleted by a", "deleted by b", "kept text");
    await deny(join(home, "orgs", "org-a"), "deleted by a", env);
    await deny(join(home, "orgs", "org-b"), "deleted by b", env);
    await runInferenceExport({ output, env });
    const text = await readFile(output, "utf8");
    expect(text).toContain("kept text");
    expect(text).not.toMatch(/deleted by/);
  });

  it("writes nothing when a list is damaged", async () => {
    const env = envFor({ CLAWQL_OBSIDIAN_VAULT_PATH: home });
    await record(env, "deleted text");
    await mkdir(join(home, ".clawql"), { recursive: true });
    await writeFile(join(home, ".clawql", "erasure-deny.json"), "{damaged", "utf8");
    await expect(runInferenceExport({ output, env })).rejects.toThrow(
      /export stopped, deleted content is unknown/
    );
    expect(await written()).toBe(false);
  });

  it("writes nothing when a hosted gateway cannot reach the database", async () => {
    const env = envFor({
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_STATE_DATABASE_URL: "postgres://clawql_state_app:x@127.0.0.1:1/clawql_state",
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        "postgres://clawql_state_system_login:x@127.0.0.1:1/clawql_state",
    });
    await record(env, "deleted text");
    await expect(runInferenceExport({ output, env })).rejects.toThrow(
      /export stopped, deleted content is unknown: .*state database unavailable/
    );
    expect(await written()).toBe(false);
  });
});

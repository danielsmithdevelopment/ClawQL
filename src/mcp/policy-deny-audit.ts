/**
 * Mirror a gateway policy deny into the org console audit chain so Home and
 * Audit can show the refusal reason. Fail soft: a disk blip must not hide the
 * tool error the caller already received.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  HASH_CHAIN_GENESIS,
  appendPostgresAuditChainRecord,
  getOrCreateOrgAuditKeyEffect,
  sealEncryptedAuditChainRecord,
  stateDatabaseUrl,
} from "clawql-core";
import { Effect } from "effect";

const ORG_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function multiTenant(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_MANAGED_MULTI_TENANT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function chainPath(orgId: string, env: NodeJS.ProcessEnv): string | null {
  const home = env.CLAWQL_HOME?.trim() || env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim();
  if (!home) return null;
  if (multiTenant(env)) return join(home, "orgs", orgId, "Dashboard", "audit-chain.jsonl");
  return join(home, "Dashboard", "audit-chain.jsonl");
}

async function readTip(path: string): Promise<{ seq: number; hash: string }> {
  try {
    const raw = await readFile(path, "utf8");
    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const last = lines.at(-1);
    if (!last) return { seq: 0, hash: HASH_CHAIN_GENESIS };
    const parsed = JSON.parse(last) as { seq?: unknown; hash?: unknown };
    if (typeof parsed.seq !== "number" || typeof parsed.hash !== "string") {
      throw new Error("corrupt audit-chain tip");
    }
    return { seq: parsed.seq, hash: parsed.hash };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { seq: 0, hash: HASH_CHAIN_GENESIS };
    }
    throw err;
  }
}

export async function appendPolicyDenyAudit(input: {
  readonly orgId: string | undefined;
  readonly toolName: string;
  readonly reason: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const orgId = input.orgId?.trim().toLowerCase() ?? "";
  if (!ORG_ID.test(orgId)) return;
  if (stateDatabaseUrl(env)) {
    const key = await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
    const now = new Date();
    const recordId = `aud_policy_${now.getTime().toString(16)}`;
    const writtenAt = now.toISOString();
    await appendPostgresAuditChainRecord({
      orgId,
      recordId,
      env,
      seal: (tip) =>
        sealEncryptedAuditChainRecord({
          id: recordId,
          orgId,
          time: writtenAt.slice(11, 19),
          actor: "gateway",
          action: "policy.deny",
          outcome: input.reason,
          tone: "warn",
          details: { toolName: input.toolName },
          writtenAt,
          seq: tip.seq + 1,
          prevHash: tip.hash,
          key,
        }),
    });
    return;
  }
  const path = chainPath(orgId, env);
  if (!path) return;
  const key = await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
  const tip = await readTip(path);
  const now = new Date();
  const recordId = `aud_policy_${now.getTime().toString(16)}`;
  const writtenAt = now.toISOString();
  const sealed = sealEncryptedAuditChainRecord({
    id: recordId,
    orgId,
    time: writtenAt.slice(11, 19),
    actor: "gateway",
    action: "policy.deny",
    outcome: input.reason,
    tone: "warn",
    details: { toolName: input.toolName },
    writtenAt,
    seq: tip.seq + 1,
    prevHash: tip.hash,
    key,
  });
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(sealed)}\n`, { encoding: "utf8", flag: "a" });
}

/** Best-effort append. Never throws to the tool caller. */
export async function appendPolicyDenyAuditSafe(input: {
  readonly orgId: string | undefined;
  readonly toolName: string;
  readonly detail: string;
}): Promise<void> {
  if (!input.detail.includes("policy_path") && !input.detail.includes("Policy blocks this call")) {
    return;
  }
  let reason = "Policy blocks this call";
  try {
    const parsed = JSON.parse(input.detail) as {
      content?: Array<{ text?: string }>;
    };
    const text = parsed.content?.[0]?.text;
    if (text) {
      const inner = JSON.parse(text) as { reason?: string };
      if (inner.reason?.trim()) reason = inner.reason.trim();
    }
  } catch {
    const match = /Policy blocks this call:[^"\\]+/.exec(input.detail);
    if (match) reason = match[0];
  }
  try {
    await appendPolicyDenyAudit({
      orgId: input.orgId,
      toolName: input.toolName,
      reason,
    });
  } catch (err) {
    console.error(`[policy-deny-audit] ${err instanceof Error ? err.message : String(err)}`);
  }
}

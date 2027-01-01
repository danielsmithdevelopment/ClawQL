/**
 * The agent accounts store as it was before changes were marked, copied from commit ac84fe8a3.
 * Tests use it to prove that an earlier version keeps the marks. Do not improve it.
 */
import { updateJsonObject } from "clawql-core";
import type { AgentAccount } from "../compensation/accounts.js";
import { resolveAgentAccountsPath } from "../config/paths.js";
import type { PayoutMethod } from "../payouts/preferences.js";

type AccountsFile = {
  agents: Record<string, AgentAccount>;
};

function parseAccountsFile(parsed: Record<string, unknown> | null, path: string): AccountsFile {
  if (!parsed) return { agents: {} };
  if (!parsed.agents || typeof parsed.agents !== "object" || Array.isArray(parsed.agents)) {
    throw new Error(`corrupt agent accounts store (expected agents object): ${path}`);
  }
  return { agents: { ...(parsed.agents as AccountsFile["agents"]) } };
}

async function mutateAccountsFile<T>(
  env: NodeJS.ProcessEnv,
  change: (file: AccountsFile) => T
): Promise<T> {
  const path = resolveAgentAccountsPath(env);
  let result!: T;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseAccountsFile(current, path);
      result = change(file);
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}

function emptyAccount(agentId: string, tenantId?: string): AgentAccount {
  return {
    agentId,
    creditsUsd: 0,
    fundsUsd: 0,
    tenantId,
    updatedAt: new Date().toISOString(),
  };
}

export async function ensureAgentAccountImpl(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
  tenantId?: string
): Promise<AgentAccount> {
  const id = agentId.trim();
  if (!id) throw new Error("agentId required");
  return mutateAccountsFile(env, (file) => {
    const existing = file.agents[id];
    if (existing) return existing;
    const created = emptyAccount(id, tenantId?.trim() || undefined);
    file.agents[id] = created;
    return created;
  });
}

export async function setAgentAccountPreferenceImpl(
  input: {
    agentId: string;
    cashoutMethod?: PayoutMethod;
    connectAccountId?: string;
    usdcWallet?: string;
    email?: string;
    tenantId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount> {
  const id = input.agentId.trim();
  return mutateAccountsFile(env, (file) => {
    const prev = file.agents[id] ?? emptyAccount(id, input.tenantId);
    const next: AgentAccount = {
      ...prev,
      cashoutMethod: input.cashoutMethod ?? prev.cashoutMethod,
      connectAccountId: input.connectAccountId?.trim() || prev.connectAccountId,
      usdcWallet: input.usdcWallet?.trim() || prev.usdcWallet,
      email: input.email?.trim() || prev.email,
      tenantId: input.tenantId?.trim() || prev.tenantId,
      updatedAt: new Date().toISOString(),
    };
    file.agents[id] = next;
    return next;
  });
}

export async function creditAgentAccountImpl(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
    tenantId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount> {
  const id = input.agentId.trim();
  const creditsAdd = input.creditsUsd ?? 0;
  const fundsAdd = input.fundsUsd ?? 0;
  if (creditsAdd < 0 || fundsAdd < 0) throw new Error("credit amounts must be >= 0");
  return mutateAccountsFile(env, (file) => {
    const prev = file.agents[id] ?? emptyAccount(id, input.tenantId);
    const next: AgentAccount = {
      ...prev,
      creditsUsd: roundMoney(prev.creditsUsd + creditsAdd),
      fundsUsd: roundMoney(prev.fundsUsd + fundsAdd),
      tenantId: input.tenantId?.trim() || prev.tenantId,
      updatedAt: new Date().toISOString(),
    };
    file.agents[id] = next;
    return next;
  });
}

export async function debitAgentAccountImpl(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount> {
  const id = input.agentId.trim();
  const creditsDebit = input.creditsUsd ?? 0;
  const fundsDebit = input.fundsUsd ?? 0;
  if (creditsDebit < 0 || fundsDebit < 0) throw new Error("debit amounts must be >= 0");
  return mutateAccountsFile(env, (file) => {
    const prev = file.agents[id];
    if (!prev) throw new Error(`Unknown agent account: ${id}`);
    if (prev.creditsUsd + 1e-9 < creditsDebit) {
      throw new Error(`Insufficient credits: have ${prev.creditsUsd}, need ${creditsDebit}`);
    }
    if (prev.fundsUsd + 1e-9 < fundsDebit) {
      throw new Error(`Insufficient funds: have ${prev.fundsUsd}, need ${fundsDebit}`);
    }
    const next: AgentAccount = {
      ...prev,
      creditsUsd: roundMoney(prev.creditsUsd - creditsDebit),
      fundsUsd: roundMoney(prev.fundsUsd - fundsDebit),
      updatedAt: new Date().toISOString(),
    };
    file.agents[id] = next;
    return next;
  });
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Agent compensation ledger — internal credits + real funds held for cash-out.
 */

import { Context, Data, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolveAgentAccountsPath } from "../config/paths.js";
import type { PayoutMethod } from "../payouts/preferences.js";

/** How an agent prefers to receive / hold value. */
export type CompensationHoldMethod = "credits" | "funds" | PayoutMethod;

export type AgentAccount = {
  readonly agentId: string;
  /** Internal swarm credits (fast; convertible at cash-out). */
  readonly creditsUsd: number;
  /** Real USD value already funded for this agent (treasury-backed). */
  readonly fundsUsd: number;
  /** Preferred cash-out destination when not specified. */
  readonly cashoutMethod?: PayoutMethod;
  readonly connectAccountId?: string;
  readonly usdcWallet?: string;
  readonly email?: string;
  readonly tenantId?: string;
  readonly updatedAt: string;
};

type AccountsFile = {
  agents: Record<string, AgentAccount>;
  /** Changes that were already made: key → the action that made it. */
  applied: Record<string, string>;
};

function parseAccountsFile(parsed: Record<string, unknown> | null, path: string): AccountsFile {
  if (!parsed) return { agents: {}, applied: {} };
  if (!parsed.agents || typeof parsed.agents !== "object" || Array.isArray(parsed.agents)) {
    throw new Error(`corrupt agent accounts store (expected agents object): ${path}`);
  }
  return {
    agents: { ...(parsed.agents as AccountsFile["agents"]) },
    applied: { ...(parsed.applied as AccountsFile["applied"] | undefined) },
  };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<AccountsFile> {
  const path = resolveAgentAccountsPath(env);
  return parseAccountsFile(await readJsonObjectFile(path, env), path);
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

/** @deprecated Prefer CompensationAccountsService.list — Promise façade retained for legacy callers. */
async function listAgentAccountsImpl(
  env: NodeJS.ProcessEnv = process.env,
  filter?: { tenantId?: string }
): Promise<AgentAccount[]> {
  const file = await loadFile(env);
  const all = Object.values(file.agents);
  const tenant = filter?.tenantId?.trim();
  if (!tenant) return all.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return all
    .filter((a) => !a.tenantId || a.tenantId === tenant)
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

export function listAgentAccountsEffect(
  env: NodeJS.ProcessEnv = process.env,
  filter?: { tenantId?: string }
): Effect.Effect<AgentAccount[], Error> {
  return Effect.tryPromise({
    try: () => listAgentAccountsImpl(env, filter),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link listAgentAccountsEffect} for Effect callers. */
export async function listAgentAccounts(
  env: NodeJS.ProcessEnv = process.env,
  filter?: { tenantId?: string }
): Promise<AgentAccount[]> {
  return Effect.runPromise(listAgentAccountsEffect(env, filter));
}

/** @deprecated Prefer CompensationAccountsService.get — Promise façade retained for legacy callers. */
async function getAgentAccountImpl(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount | undefined> {
  const file = await loadFile(env);
  return file.agents[agentId.trim()];
}

export function getAgentAccountEffect(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AgentAccount | undefined, Error> {
  return Effect.tryPromise({
    try: () => getAgentAccountImpl(agentId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getAgentAccountEffect} for Effect callers. */
export async function getAgentAccount(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount | undefined> {
  return Effect.runPromise(getAgentAccountEffect(agentId, env));
}

/** @deprecated Prefer CompensationAccountsService.ensure — Promise façade retained for legacy callers. */
async function ensureAgentAccountImpl(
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

export function ensureAgentAccountEffect(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
  tenantId?: string
): Effect.Effect<AgentAccount, Error> {
  return Effect.tryPromise({
    try: () => ensureAgentAccountImpl(agentId, env, tenantId),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link ensureAgentAccountEffect} for Effect callers. */
export async function ensureAgentAccount(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
  tenantId?: string
): Promise<AgentAccount> {
  return Effect.runPromise(ensureAgentAccountEffect(agentId, env, tenantId));
}

/** @deprecated Prefer CompensationAccountsService.setPreference — Promise façade retained for legacy callers. */
async function setAgentAccountPreferenceImpl(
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

export function setAgentAccountPreferenceEffect(
  input: {
    agentId: string;
    cashoutMethod?: PayoutMethod;
    connectAccountId?: string;
    usdcWallet?: string;
    email?: string;
    tenantId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AgentAccount, Error> {
  return Effect.tryPromise({
    try: () => setAgentAccountPreferenceImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setAgentAccountPreferenceEffect} for Effect callers. */
export async function setAgentAccountPreference(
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
  return Effect.runPromise(setAgentAccountPreferenceEffect(input, env));
}

/** @deprecated Prefer CompensationAccountsService.credit — Promise façade retained for legacy callers. */
async function creditAgentAccountImpl(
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

export function creditAgentAccountEffect(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
    tenantId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AgentAccount, Error> {
  return Effect.tryPromise({
    try: () => creditAgentAccountImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link creditAgentAccountEffect} for Effect callers. */
export async function creditAgentAccount(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
    tenantId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount> {
  return Effect.runPromise(creditAgentAccountEffect(input, env));
}

/** @deprecated Prefer CompensationAccountsService.debit — Promise façade retained for legacy callers. */
async function debitAgentAccountImpl(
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

export function debitAgentAccountEffect(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AgentAccount, Error> {
  return Effect.tryPromise({
    try: () => debitAgentAccountImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link debitAgentAccountEffect} for Effect callers. */
export async function debitAgentAccount(
  input: {
    agentId: string;
    creditsUsd?: number;
    fundsUsd?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentAccount> {
  return Effect.runPromise(debitAgentAccountEffect(input, env));
}

/** The change was refused, so it is certain that nothing was changed. */
export class AgentAccountRefusal extends Error {}

/**
 * Add to (or, with negative amounts, take from) an agent account once per key.
 * The mark is saved together with the balance, so a crash cannot separate them.
 */
export async function changeAgentAccountOnce(
  input: {
    agentId: string;
    /** In US dollars. Negative to take money out. */
    creditsUsd?: number;
    fundsUsd?: number;
    tenantId?: string;
    key: string;
    actionId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ account: AgentAccount; alreadyApplied: boolean }> {
  const id = input.agentId.trim();
  const credits = input.creditsUsd ?? 0;
  const funds = input.fundsUsd ?? 0;
  return mutateAccountsFile(env, (file) => {
    const prev = file.agents[id] ?? emptyAccount(id, input.tenantId);
    const appliedBy = file.applied[input.key];
    if (appliedBy === input.actionId) return { account: prev, alreadyApplied: true };
    if (appliedBy) throw new AgentAccountRefusal(`Already done by action ${appliedBy}`);
    if (prev.creditsUsd + credits < -1e-9) {
      throw new AgentAccountRefusal(
        `Insufficient credits: have ${prev.creditsUsd}, need ${-credits}`
      );
    }
    if (prev.fundsUsd + funds < -1e-9) {
      throw new AgentAccountRefusal(`Insufficient funds: have ${prev.fundsUsd}, need ${-funds}`);
    }
    const account: AgentAccount = {
      ...prev,
      creditsUsd: roundMoney(prev.creditsUsd + credits),
      fundsUsd: roundMoney(prev.fundsUsd + funds),
      tenantId: input.tenantId?.trim() || prev.tenantId,
      updatedAt: new Date().toISOString(),
    };
    file.agents[id] = account;
    file.applied[input.key] = input.actionId;
    return { account, alreadyApplied: false };
  });
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export class CompensationAccountsError extends Data.TaggedError("CompensationAccountsError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

type SetAgentAccountPreferenceInput = Parameters<typeof setAgentAccountPreference>[0];
type CreditAgentAccountInput = Parameters<typeof creditAgentAccount>[0];
type DebitAgentAccountInput = Parameters<typeof debitAgentAccount>[0];

/** Effect surface over the agent compensation accounts ledger (credits + funds held for cash-out). */
export class CompensationAccountsService extends Context.Service<
  CompensationAccountsService,
  {
    readonly get: (
      agentId: string
    ) => Effect.Effect<AgentAccount | undefined, CompensationAccountsError>;
    readonly list: (filter?: {
      tenantId?: string;
    }) => Effect.Effect<AgentAccount[], CompensationAccountsError>;
    readonly ensure: (
      agentId: string,
      tenantId?: string
    ) => Effect.Effect<AgentAccount, CompensationAccountsError>;
    readonly setPreference: (
      input: SetAgentAccountPreferenceInput
    ) => Effect.Effect<AgentAccount, CompensationAccountsError>;
    readonly credit: (
      input: CreditAgentAccountInput
    ) => Effect.Effect<AgentAccount, CompensationAccountsError>;
    readonly debit: (
      input: DebitAgentAccountInput
    ) => Effect.Effect<AgentAccount, CompensationAccountsError>;
    /** Changes the balance at most once per key. */
    readonly changeOnce: (
      input: Parameters<typeof changeAgentAccountOnce>[0]
    ) => Effect.Effect<
      { account: AgentAccount; alreadyApplied: boolean },
      CompensationAccountsError
    >;
  }
>()("clawql/CompensationAccountsService") {}

export function compensationAccountsLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<CompensationAccountsService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof CompensationAccountsError
          ? cause
          : new CompensationAccountsError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    CompensationAccountsService,
    CompensationAccountsService.of({
      get: (agentId) => run("Failed to load agent account", () => getAgentAccount(agentId, env)),
      list: (filter) => run("Failed to list agent accounts", () => listAgentAccounts(env, filter)),
      ensure: (agentId, tenantId) =>
        run("Failed to ensure agent account", () => ensureAgentAccount(agentId, env, tenantId)),
      setPreference: (input) =>
        run("Failed to set agent account preference", () => setAgentAccountPreference(input, env)),
      credit: (input) =>
        run("Failed to credit agent account", () => creditAgentAccount(input, env)),
      debit: (input) => run("Failed to debit agent account", () => debitAgentAccount(input, env)),
      changeOnce: (input) =>
        run("Failed to change agent account", () => changeAgentAccountOnce(input, env)),
    })
  );
}

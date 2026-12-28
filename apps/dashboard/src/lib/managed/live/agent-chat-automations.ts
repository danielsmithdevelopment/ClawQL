/**
 * Agent Chat schedules and inbound webhook automations (parity P8).
 *
 * Durable per org under Dashboard/agent-chat-automations.json.
 * A deploy-level token-hash index lets an inbound webhook find the org
 * without a console session. Schedules fire in this process via a tick;
 * this is not a distributed scheduler. The poller starts when an admin loads
 * or saves automations. A console restart stops it until that happens again.
 *
 * The managed /automations console page stays nav-hidden. The working
 * surface is Agent Chat.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { getAgentChatRegisteredRepositoryEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import {
  listAgentChatProvidersEffect,
  sendAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import {
  HostedExecutionBlockedError,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_AUTOMATIONS_VERSION = 1 as const;

export const AUTOMATION_ID_RE = /^aca_[a-f0-9]{12}$/;
export const WEBHOOK_TOKEN_RE = /^[a-f0-9]{64}$/;

const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;
const PROMPT_LIMIT = 8_000;
const TRIGGER_CAP = 200;
const DEFAULT_TICK_MS = 15_000;

export type AgentChatAutomationKind = "schedule" | "webhook";

export type AgentChatAutomation = {
  readonly id: string;
  readonly kind: AgentChatAutomationKind;
  readonly name: string;
  readonly repositoryId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly intervalMs: number | null;
  readonly nextRunAt: string | null;
  readonly webhookTokenHash: string | null;
  /** Shown to org admins so they can copy the paired webhook URL. */
  readonly webhookToken: string | null;
  readonly createdBy: string;
  readonly createdByUserId: string | null;
  readonly createdAt: string;
  readonly lastFiredAt: string | null;
};

export type AgentChatAutomationPublic = {
  readonly id: string;
  readonly kind: AgentChatAutomationKind;
  readonly name: string;
  readonly repositoryId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly intervalMs: number | null;
  readonly nextRunAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly lastFiredAt: string | null;
  readonly webhookPath: string | null;
};

export type AgentChatAutomationTrigger = {
  readonly id: string;
  readonly automationId: string;
  readonly source: AgentChatAutomationKind;
  readonly at: string;
  readonly sessionId: string | null;
  readonly status: "started" | "blocked" | "failed";
  readonly reason: string | null;
};

type AutomationsFile = {
  version: typeof AGENT_CHAT_AUTOMATIONS_VERSION;
  automations: AgentChatAutomation[];
  triggers: AgentChatAutomationTrigger[];
};

type IndexEntry = {
  readonly tokenHash: string;
  readonly orgId: string;
  readonly automationId: string;
};

type IndexFile = {
  version: typeof AGENT_CHAT_AUTOMATIONS_VERSION;
  entries: IndexEntry[];
};

export class AgentChatWebhookAuthError extends Error {
  readonly name = "AgentChatWebhookAuthError";
  readonly status = 401;
  constructor(message = "Webhook token missing or wrong") {
    super(message);
  }
}

const emptyFile = (): AutomationsFile => ({
  version: AGENT_CHAT_AUTOMATIONS_VERSION,
  automations: [],
  triggers: [],
});

const emptyIndex = (): IndexFile => ({
  version: AGENT_CHAT_AUTOMATIONS_VERSION,
  entries: [],
});

function newAutomationId(): string {
  return `aca_${randomBytes(6).toString("hex")}`;
}

function newTriggerId(): string {
  return `act_${randomBytes(6).toString("hex")}`;
}

export function hashWebhookToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function asString(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function normalizeAutomation(raw: unknown): AgentChatAutomation | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = asString(row.id);
  if (!AUTOMATION_ID_RE.test(id)) return null;
  const kind = row.kind === "schedule" || row.kind === "webhook" ? row.kind : null;
  if (!kind) return null;
  const repositoryId = asString(row.repositoryId);
  const providerId = asString(row.providerId);
  const modelId = asString(row.modelId);
  const prompt = asString(row.prompt);
  if (!repositoryId || !providerId || !modelId || !prompt) return null;
  const intervalMs =
    typeof row.intervalMs === "number" && Number.isFinite(row.intervalMs) ? row.intervalMs : null;
  return {
    id,
    kind,
    name: asString(row.name) || (kind === "schedule" ? "Schedule" : "Webhook"),
    repositoryId,
    providerId,
    modelId,
    prompt,
    intervalMs: kind === "schedule" ? intervalMs : null,
    nextRunAt: kind === "schedule" ? asString(row.nextRunAt) || null : null,
    webhookTokenHash: kind === "webhook" ? asString(row.webhookTokenHash) || null : null,
    webhookToken: kind === "webhook" ? asString(row.webhookToken) || null : null,
    createdBy: asString(row.createdBy),
    createdByUserId: asString(row.createdByUserId) || null,
    createdAt: asString(row.createdAt) || new Date().toISOString(),
    lastFiredAt: asString(row.lastFiredAt) || null,
  };
}

function normalizeTrigger(raw: unknown): AgentChatAutomationTrigger | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = asString(row.id);
  const automationId = asString(row.automationId);
  const source = row.source === "schedule" || row.source === "webhook" ? row.source : null;
  const status =
    row.status === "started" || row.status === "blocked" || row.status === "failed"
      ? row.status
      : null;
  if (!id || !automationId || !source || !status) return null;
  return {
    id,
    automationId,
    source,
    at: asString(row.at) || new Date().toISOString(),
    sessionId: asString(row.sessionId) || null,
    status,
    reason: asString(row.reason) || null,
  };
}

export function toPublicAutomation(
  row: AgentChatAutomation,
  opts: { readonly includeWebhookSecret: boolean }
): AgentChatAutomationPublic {
  const webhookPath =
    row.kind === "webhook" && opts.includeWebhookSecret && row.webhookToken
      ? `/api/agent-chat/hooks/${row.id}?token=${row.webhookToken}`
      : row.kind === "webhook"
        ? `/api/agent-chat/hooks/${row.id}`
        : null;
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    repositoryId: row.repositoryId,
    providerId: row.providerId,
    modelId: row.modelId,
    prompt: row.prompt,
    intervalMs: row.intervalMs,
    nextRunAt: row.nextRunAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastFiredAt: row.lastFiredAt,
    webhookPath,
  };
}

export const resolveAgentChatAutomationsPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-automations.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function resolveIndexPath(env: NodeJS.ProcessEnv): string {
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  return join(home, "Dashboard", "agent-chat-automation-index.json");
}

function parseAutomations(parsed: Record<string, unknown> | null, path: string): AutomationsFile {
  if (!parsed) return emptyFile();
  if (parsed.version !== AGENT_CHAT_AUTOMATIONS_VERSION || !Array.isArray(parsed.automations)) {
    throw new Error(`corrupt agent chat automations: ${path}`);
  }
  const triggers = Array.isArray(parsed.triggers) ? parsed.triggers : [];
  return {
    version: AGENT_CHAT_AUTOMATIONS_VERSION,
    automations: parsed.automations
      .map((row) => normalizeAutomation(row))
      .filter((row): row is AgentChatAutomation => row !== null),
    triggers: triggers
      .map((row) => normalizeTrigger(row))
      .filter((row): row is AgentChatAutomationTrigger => row !== null),
  };
}

async function readAutomations(path: string, env: NodeJS.ProcessEnv): Promise<AutomationsFile> {
  return parseAutomations(await readJsonObjectFile(path, env), path);
}

function parseIndex(parsed: Record<string, unknown> | null, path: string): IndexFile {
  if (!parsed) return emptyIndex();
  if (parsed.version !== AGENT_CHAT_AUTOMATIONS_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`corrupt agent chat automation index: ${path}`);
  }
  return {
    version: AGENT_CHAT_AUTOMATIONS_VERSION,
    entries: parsed.entries
      .map((raw) => {
        if (!raw || typeof raw !== "object") return null;
        const row = raw as Record<string, unknown>;
        const tokenHash = asString(row.tokenHash);
        const orgId = asString(row.orgId);
        const automationId = asString(row.automationId);
        if (!tokenHash || !orgId || !AUTOMATION_ID_RE.test(automationId)) return null;
        return { tokenHash, orgId, automationId };
      })
      .filter((row): row is IndexEntry => row !== null),
  };
}

async function readIndex(path: string, env: NodeJS.ProcessEnv): Promise<IndexFile> {
  return parseIndex(await readJsonObjectFile(path, env), path);
}

export const listAgentChatAutomationsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly automations: readonly AgentChatAutomation[];
    readonly triggers: readonly AgentChatAutomationTrigger[];
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatAutomationsPathEffect(input);
    const file = yield* Effect.tryPromise({
      try: () => readAutomations(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { automations: file.automations, triggers: file.triggers };
  });

export const createAgentChatAutomationEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly kind: AgentChatAutomationKind;
  readonly name?: string | null;
  readonly repositoryId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly intervalMs?: number | null;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatAutomation, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const prompt = input.prompt.trim();
    if (!prompt) {
      return yield* Effect.fail(new Error("Prompt is required"));
    }
    if (prompt.length > PROMPT_LIMIT) {
      return yield* Effect.fail(new Error("Prompt is too long"));
    }
    const repositoryId = input.repositoryId.trim();
    const registered = yield* getAgentChatRegisteredRepositoryEffect({
      orgId: input.orgId,
      repositoryId,
      env,
    });
    if (!registered) {
      return yield* Effect.fail(new Error("Registered repository not found."));
    }
    const providerId = input.providerId.trim();
    const modelId = input.modelId.trim();
    if (!providerId || !modelId) {
      return yield* Effect.fail(new Error("Choose an agent and a model."));
    }
    const providers = yield* listAgentChatProvidersEffect(env, input.orgId);
    const provider = providers.find((row) => row.id === providerId);
    if (!provider) {
      return yield* Effect.fail(new Error("Unknown provider"));
    }
    const modelAllowed = provider.models.includes(modelId);
    if (!modelAllowed) {
      return yield* Effect.fail(new Error(provider.reason ?? "That model is not available."));
    }

    const now = input.now ?? new Date();
    let intervalMs: number | null = null;
    let nextRunAt: string | null = null;
    let webhookToken: string | null = null;
    let webhookTokenHash: string | null = null;
    if (input.kind === "schedule") {
      const raw = input.intervalMs ?? 0;
      if (!Number.isFinite(raw) || raw < MIN_INTERVAL_MS || raw > MAX_INTERVAL_MS) {
        return yield* Effect.fail(
          new Error("Schedule interval must be between 1 second and 7 days.")
        );
      }
      intervalMs = Math.floor(raw);
      nextRunAt = new Date(now.getTime() + intervalMs).toISOString();
    } else {
      webhookToken = randomBytes(32).toString("hex");
      webhookTokenHash = hashWebhookToken(webhookToken);
    }

    const created: AgentChatAutomation = {
      id: newAutomationId(),
      kind: input.kind,
      name: (input.name ?? "").trim() || (input.kind === "schedule" ? "Schedule" : "Webhook"),
      repositoryId: registered.id,
      providerId,
      modelId,
      prompt,
      intervalMs,
      nextRunAt,
      webhookTokenHash,
      webhookToken,
      createdBy: input.actor,
      createdByUserId: input.actorUserId?.trim() || null,
      createdAt: now.toISOString(),
      lastFiredAt: null,
    };

    const path = yield* resolveAgentChatAutomationsPathEffect({ orgId: input.orgId, env });
    yield* Effect.tryPromise({
      try: async () => {
        await updateJsonObject(
          path,
          (current) => {
            const file = parseAutomations(current, path);
            file.automations.push(created);
            return file as unknown as Record<string, unknown>;
          },
          env
        );
        if (webhookTokenHash) {
          const indexPath = resolveIndexPath(env);
          await updateJsonObject(
            indexPath,
            (current) => {
              const index = parseIndex(current, indexPath);
              index.entries = index.entries.filter((row) => row.automationId !== created.id);
              index.entries.push({
                tokenHash: webhookTokenHash,
                orgId: input.orgId,
                automationId: created.id,
              });
              return index as unknown as Record<string, unknown>;
            },
            env
          );
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.automation_create",
        outcome: `${created.kind} ${created.id} bound to ${registered.fullName}`,
        tone: "ok",
      },
      env
    );

    return created;
  });

async function appendTrigger(
  path: string,
  trigger: AgentChatAutomationTrigger,
  env: NodeJS.ProcessEnv
): Promise<void> {
  await updateJsonObject(
    path,
    (current) => {
      const file = parseAutomations(current, path);
      file.triggers = [...file.triggers, trigger].slice(-TRIGGER_CAP);
      return file as unknown as Record<string, unknown>;
    },
    env
  );
}

export const fireAgentChatAutomationEffect = (input: {
  readonly orgId: string;
  readonly automation: AgentChatAutomation;
  readonly source: AgentChatAutomationKind;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatAutomationTrigger, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const at = now.toISOString();
    const path = yield* resolveAgentChatAutomationsPathEffect({ orgId: input.orgId, env });
    const pending: AgentChatAutomationTrigger = {
      id: newTriggerId(),
      automationId: input.automation.id,
      source: input.source,
      at,
      sessionId: null,
      status: "failed",
      reason: "Turn attempt not finished",
    };
    yield* Effect.tryPromise({
      try: () => appendTrigger(path, pending, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: `automation:${input.automation.id}`,
        action: "agent_chat.automation_trigger",
        outcome: `${input.source} ${input.automation.id}`,
        tone: "ok",
      },
      env
    );

    let nextRunAt: string | null | undefined;
    if (input.automation.kind === "schedule" && input.automation.intervalMs) {
      nextRunAt = new Date(now.getTime() + input.automation.intervalMs).toISOString();
    }

    const finish = (trigger: AgentChatAutomationTrigger) =>
      Effect.tryPromise({
        try: () =>
          updateJsonObject(
            path,
            (current) => {
              const file = parseAutomations(current, path);
              file.triggers = file.triggers.map((row) => (row.id === trigger.id ? trigger : row));
              file.automations = file.automations.map((row) => {
                if (row.id !== input.automation.id) return row;
                return {
                  ...row,
                  lastFiredAt: at,
                  nextRunAt: nextRunAt === undefined ? row.nextRunAt : nextRunAt,
                };
              });
              return file as unknown as Record<string, unknown>;
            },
            env
          ),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

    const sendExit = yield* Effect.tryPromise({
      try: () =>
        Effect.runPromiseExit(
          sendAgentChatTurnEffect({
            prompt: input.automation.prompt,
            providerId: input.automation.providerId,
            modelId: input.automation.modelId,
            repositoryId: input.automation.repositoryId,
            orgId: input.orgId,
            actor: `automation:${input.automation.id}`,
            actorUserId: input.automation.createdByUserId,
            env,
          })
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (sendExit._tag === "Failure") {
      const first = firstEffectFailureError(sendExit.cause);
      const reason =
        first instanceof Error
          ? first.message
          : typeof first === "string" && first.trim()
            ? first
            : "Agent Chat turn failed to start";
      const failed: AgentChatAutomationTrigger = {
        ...pending,
        status: "failed",
        reason,
      };
      yield* finish(failed);
      return failed;
    }

    const session = sendExit.value;
    const blocked = session.status === "blocked";
    const done: AgentChatAutomationTrigger = {
      ...pending,
      sessionId: session.id,
      status: blocked ? "blocked" : "started",
      reason: blocked ? session.reason : null,
    };
    yield* finish(done);
    return done;
  });

export const acceptAgentChatWebhookEffect = (input: {
  readonly automationId: string;
  readonly token: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatAutomationTrigger, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const token = (input.token ?? "").trim();
    if (!token) {
      return yield* Effect.fail(new AgentChatWebhookAuthError("Webhook token missing"));
    }
    if (!WEBHOOK_TOKEN_RE.test(token) || !AUTOMATION_ID_RE.test(input.automationId.trim())) {
      return yield* Effect.fail(new AgentChatWebhookAuthError("Webhook token wrong"));
    }
    const tokenHash = hashWebhookToken(token);
    const indexPath = resolveIndexPath(env);
    const index = yield* Effect.tryPromise({
      try: () => readIndex(indexPath, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const entry = index.entries.find(
      (row) =>
        row.automationId === input.automationId.trim() && hashesEqual(row.tokenHash, tokenHash)
    );
    if (!entry) {
      return yield* Effect.fail(new AgentChatWebhookAuthError("Webhook token wrong"));
    }
    const listed = yield* listAgentChatAutomationsEffect({ orgId: entry.orgId, env });
    const automation = listed.automations.find((row) => row.id === entry.automationId);
    if (!automation || automation.kind !== "webhook" || !automation.webhookTokenHash) {
      return yield* Effect.fail(new AgentChatWebhookAuthError("Webhook token wrong"));
    }
    if (!hashesEqual(automation.webhookTokenHash, tokenHash)) {
      return yield* Effect.fail(new AgentChatWebhookAuthError("Webhook token wrong"));
    }
    const providers = yield* listAgentChatProvidersEffect(env, entry.orgId);
    const provider = providers.find((row) => row.id === automation.providerId);
    if (isHostedExecutionBlocked(env) && provider?.kind === "coding-agent") {
      const creator = automation.createdByUserId?.trim() || "";
      if (!creator) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "acceptAgentChatWebhook" })
        );
      }
    }
    return yield* fireAgentChatAutomationEffect({
      orgId: entry.orgId,
      automation,
      source: "webhook",
      env,
    });
  });

export const tickAgentChatAutomationsEffect = (input: {
  readonly orgId: string;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly AgentChatAutomationTrigger[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const listed = yield* listAgentChatAutomationsEffect({ orgId: input.orgId, env });
    const due = listed.automations.filter((row) => {
      if (row.kind !== "schedule" || !row.nextRunAt) return false;
      const at = Date.parse(row.nextRunAt);
      return Number.isFinite(at) && at <= now.getTime();
    });
    const fired: AgentChatAutomationTrigger[] = [];
    for (const automation of due) {
      const trigger = yield* fireAgentChatAutomationEffect({
        orgId: input.orgId,
        automation,
        source: "schedule",
        now,
        env,
      });
      fired.push(trigger);
    }
    return fired;
  });

type TickerState = {
  timer: ReturnType<typeof setInterval> | null;
  orgIds: Set<string>;
};

const tickerGlobal = globalThis as typeof globalThis & {
  __clawqlAgentChatAutomationTicker?: TickerState;
};

function tickerState(): TickerState {
  if (!tickerGlobal.__clawqlAgentChatAutomationTicker) {
    tickerGlobal.__clawqlAgentChatAutomationTicker = { timer: null, orgIds: new Set() };
  }
  return tickerGlobal.__clawqlAgentChatAutomationTicker;
}

async function tickKnownOrgs(env: NodeJS.ProcessEnv): Promise<void> {
  const state = tickerState();
  const now = new Date();
  for (const orgId of [...state.orgIds]) {
    await Effect.runPromise(tickAgentChatAutomationsEffect({ orgId, now, env })).catch(
      () => undefined
    );
  }
}

/** Start an in-process poller. Not a distributed scheduler. */
export function ensureAgentChatAutomationTicker(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (env.CLAWQL_AGENT_CHAT_AUTOMATION_TICKER === "0") return;
  const trimmed = orgId.trim();
  if (!trimmed) return;
  const state = tickerState();
  state.orgIds.add(trimmed);
  if (state.timer) return;
  const raw = Number(env.CLAWQL_AGENT_CHAT_AUTOMATION_TICK_MS ?? DEFAULT_TICK_MS);
  const ms = Number.isFinite(raw) && raw >= 250 ? raw : DEFAULT_TICK_MS;
  state.timer = setInterval(() => {
    void tickKnownOrgs(env);
  }, ms);
  state.timer.unref?.();
}

export function stopAgentChatAutomationTickerForTests(): void {
  const state = tickerState();
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  state.orgIds.clear();
}

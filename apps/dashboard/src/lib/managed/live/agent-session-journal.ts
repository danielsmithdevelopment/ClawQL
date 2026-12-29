/**
 * Org-scoped Cloud Agent Chat journal.
 * Durable under Dashboard/agent-sessions.json. Multi-tenant paths stay partitioned.
 * Schema version 2: nullable governance / audit / checkpoint fields for parallel tracks.
 */
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  AGENT_SESSION_THREAD_KIND,
  decryptAgentSessionThread,
  deleteJsonObjectFile,
  deletePostgresJsonObject,
  encryptAgentSessionThread,
  isSafeAgentSessionId,
  listPostgresJsonStatePaths,
  listPostgresJsonStatePathsForOrg,
  orgIdFromStatePath,
  readJsonObjectFile,
  relativeStatePath,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";

import {
  AGENT_CHAT_ATTENTION_RANK,
  compareAgentChatSessionsByAttention,
  sortAgentChatSessionsByAttention,
} from "@/lib/managed/live/agent-chat-attention";
import {
  normalizeAgentChatRepository,
  type AgentChatRepositoryBinding,
} from "@/lib/managed/live/agent-chat-provision";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type { AgentChatRepositoryBinding };

export const AGENT_CHAT_JOURNAL_VERSION = 2 as const;

export {
  AGENT_CHAT_ATTENTION_RANK,
  compareAgentChatSessionsByAttention,
  sortAgentChatSessionsByAttention,
};

export type AgentChatMessageRole = "operator" | "agent" | "system";

export type TurnSource = {
  readonly n: number;
  readonly notePath: string;
  readonly title: string;
  readonly page: number | null;
  readonly location?: string | null;
  readonly snippet: string;
  /** The text came from text recognition, so the reader should check the original. */
  readonly fromScan?: boolean;
};

export type AgentChatMessage = {
  readonly id: string;
  readonly role: AgentChatMessageRole;
  readonly text: string;
  readonly at: string;
  readonly sources?: readonly TurnSource[];
};

export type AgentChatActivityKind = "thought" | "tool" | "status" | "reply";

export type AgentChatPolicyOutcome = "allowed" | "parked" | "blocked";

export type AgentChatPolicyDecision = {
  readonly outcome: AgentChatPolicyOutcome;
  readonly ruleId: string | null;
};

export type AgentChatActivity = {
  readonly id: string;
  readonly kind: AgentChatActivityKind;
  readonly title: string;
  readonly detail: string;
  readonly at: string;
  readonly policyDecision: AgentChatPolicyDecision | null;
  readonly taintLabels: readonly string[] | null;
  readonly wormEntryId: string | null;
  readonly checkpointRef: string | null;
};

export type AgentChatChangeKind = "text" | "binary" | "too_large";
export type AgentChatChangeAuthor = "agent" | "person";

export type AgentChatChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed" | "renamed";
  readonly diff: string;
  /** Track C2: text diff vs binary / oversized placeholder. */
  readonly kind: AgentChatChangeKind;
  /** Track C2: previous path when status is renamed. */
  readonly renamedFrom: string | null;
  /** Track C2: who produced the edit (agent turn vs person). */
  readonly authoredBy: AgentChatChangeAuthor | null;
};

export type AgentChatQueuedPrompt = {
  readonly id: string;
  readonly text: string;
  readonly at: string;
  /** User id of the person who queued this message; null on legacy rows (searches org notes only). */
  readonly senderUserId?: string | null;
  readonly senderIsAdmin?: boolean;
};

/** Canonical session lifecycle for attention sorting (Track E). */
export type AgentChatSessionStatus = "working" | "waiting_approval" | "blocked" | "done" | "idle";

/** Console ↔ runner host kind (Track D2). */
export type AgentChatRunnerKind = "remote" | "local_fallback";

/** GitHub check conclusion recorded from the forge, never from a finished turn. */
export type AgentChatPullRequestCheckConclusion = "success" | "failure" | "pending" | "unread";

export type AgentChatPullRequestChecks = {
  readonly conclusion: AgentChatPullRequestCheckConclusion;
  readonly failed: readonly string[];
  readonly detail: string;
  readonly sha: string | null;
  readonly at: string;
  /** `github` when the forge answered; null when checks could not be read. */
  readonly source: "github" | null;
  readonly followUpFingerprint: string | null;
};

/** Track C4 — pull request opened from an Agent Chat thread. */
export type AgentChatPullRequest = {
  readonly url: string;
  readonly number: number | null;
  readonly title: string;
  readonly branch: string;
  readonly base: string;
  readonly body: string;
  readonly comments: readonly { readonly author: string; readonly body: string }[];
  readonly reviewers: readonly string[];
  readonly checks?: AgentChatPullRequestChecks | null;
};

const CHECK_CONCLUSIONS = new Set<AgentChatPullRequestCheckConclusion>([
  "success",
  "failure",
  "pending",
  "unread",
]);

export function normalizeAgentChatPullRequestChecks(
  raw: unknown
): AgentChatPullRequestChecks | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.conclusion !== "string" ||
    !CHECK_CONCLUSIONS.has(row.conclusion as AgentChatPullRequestCheckConclusion)
  ) {
    return null;
  }
  const conclusion = row.conclusion as AgentChatPullRequestCheckConclusion;
  const source = conclusion === "unread" ? null : row.source === "github" ? "github" : null;
  // A success row without a forge source is discarded — never keep an inferred pass.
  if (conclusion === "success" && source !== "github") return null;
  return {
    conclusion,
    failed: Array.isArray(row.failed)
      ? row.failed.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      : [],
    detail: typeof row.detail === "string" ? row.detail : "",
    sha: typeof row.sha === "string" && row.sha.trim() ? row.sha.trim() : null,
    at: typeof row.at === "string" && row.at ? row.at : nowIso(),
    source,
    followUpFingerprint:
      typeof row.followUpFingerprint === "string" && row.followUpFingerprint
        ? row.followUpFingerprint
        : null,
  };
}

export function normalizeAgentChatPullRequest(raw: unknown): AgentChatPullRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.url !== "string" || !row.url.trim()) return null;
  return {
    url: row.url.trim(),
    number: typeof row.number === "number" && Number.isFinite(row.number) ? row.number : null,
    title: typeof row.title === "string" ? row.title : "",
    branch: typeof row.branch === "string" ? row.branch : "",
    base: typeof row.base === "string" ? row.base : "main",
    body: typeof row.body === "string" ? row.body : "",
    comments: Array.isArray(row.comments)
      ? row.comments
          .filter((item) => item && typeof item === "object")
          .map((item) => {
            const comment = item as Record<string, unknown>;
            return {
              author: typeof comment.author === "string" ? comment.author : "",
              body: typeof comment.body === "string" ? comment.body : "",
            };
          })
      : [],
    reviewers: Array.isArray(row.reviewers)
      ? row.reviewers.filter((item): item is string => typeof item === "string")
      : [],
    checks: normalizeAgentChatPullRequestChecks(row.checks),
  };
}

export type AgentChatPendingPermission = {
  readonly id: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly argumentDigest: string | null;
  readonly wormEntryId: string | null;
  /** Canonical JSON of the parked request args (Track B2). */
  readonly argumentsJson: string | null;
  /** Set when a person decides; journal waiters poll this (Track B1). */
  readonly decision: "allow-once" | "reject-once" | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** Set while a decide is in flight so two clicks apply at most once. */
  readonly decidingAt?: string | null;
  /** Hosted runner: sent until the computer confirms, then applied. */
  readonly delivery?: "sent" | "applied" | null;
};

export type AgentChatPendingGitConfigSetting = {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
};

export type AgentChatPendingGitConfigChange = {
  readonly reason: string;
  readonly pendingConfigHash: string;
  readonly changedSettings: readonly AgentChatPendingGitConfigSetting[];
  readonly detectedAt: string;
};

export type AgentChatBrowserCapture = {
  readonly id: string;
  readonly at: string;
  readonly url: string;
  readonly selector: string;
  readonly html: string;
  readonly css: string;
  readonly mimeType?: "image/png" | "image/jpeg";
  readonly filename?: string;
  readonly dataUrl?: string;
  readonly pngBase64: string;
};

export type AgentChatSession = {
  readonly id: string;
  readonly title: string;
  readonly status: AgentChatSessionStatus;
  readonly permissionPolicy: "approval-required";
  readonly codingAgent: string | null;
  readonly providerId: string | null;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly reason: string | null;
  /** Console user id that created the thread; null on legacy journals. */
  readonly createdByUserId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly AgentChatMessage[];
  readonly pendingPermission: AgentChatPendingPermission | null;
  readonly workspaceLabel: string | null;
  readonly activity: readonly AgentChatActivity[];
  readonly changes: readonly AgentChatChange[];
  readonly queued: readonly AgentChatQueuedPrompt[];
  readonly checkpointRef: string | null;
  /** Latest permission decision for journal waiters after pending is cleared (Track B1). */
  readonly lastPermissionDecision: {
    readonly id: string;
    readonly decision: "allow-once" | "reject-once";
    readonly decidedBy: string;
    readonly decidedAt: string;
    readonly argumentDigest: string | null;
  } | null;
  /** Track D2: remote runner vs console local CLI fallback. */
  readonly runnerKind: AgentChatRunnerKind | null;
  /** Track D2: human-readable host label from session.started / local fallback. */
  readonly hostLabel: string | null;
  /** Track C4: open pull request opened from this thread (null until shipped). */
  readonly pullRequest?: AgentChatPullRequest | null;
  /** Last org-stored command result. passed is true only when exitCode is 0. */
  readonly lastCommandResult?: {
    readonly kind: "setup" | "check" | "shell";
    readonly command: string;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly output: string;
    readonly passed: boolean;
    readonly at: string;
  } | null;
  readonly previewUrl?: string | null;
  readonly lastBrowserCapture?: AgentChatBrowserCapture | null;
  readonly browserCaptures?: readonly AgentChatBrowserCapture[];
  readonly handoffFromSessionId?: string | null;
  /** Parent thread when this session was started as a delegated child. */
  readonly parentSessionId?: string | null;
  /** ADR 0021: connected repository checkout for this thread. */
  readonly repository: AgentChatRepositoryBinding | null;
  /** Soft-archive timestamp; hidden from the default session list. */
  readonly archivedAt: string | null;
  /** Soft-delete timestamp; hidden from list and direct get. */
  readonly deletedAt: string | null;
  /** T10: paired customer computer for this thread. Old sessions load as null. */
  readonly runnerId?: string | null;
  /** T10: project on that computer. Old sessions load as null. */
  readonly projectId?: string | null;
  /** T24: thread used local-only document text. Old sessions load as false. */
  readonly localOnly?: boolean;
  /** T43: thread used a private note or document. Guest links are refused. */
  readonly usedPrivateNote?: boolean;
  /** T15: whether memory recall runs on turns in this thread. Defaults to true. */
  readonly memoryEnabled?: boolean;
  /** Last runner event applied to this thread. Old sessions load as 0. */
  readonly runnerEventSeq?: number;
  /** T14: where the cloud-model key came from. Launch records `"org"` only. */
  readonly keySource?: "org" | null;
  /** Set when Stop is requested so any dashboard replica can cancel an in-flight cloud turn. */
  readonly turnStopRequestedAt?: string | null;
  /** T15 step 5: sources for an in-flight async turn (mesh local handoff or remote runner) until the reply lands. */
  readonly pendingTurnSources?: readonly TurnSource[] | null;
  /** T11 safe-git: pending local git config change awaiting explicit thread-owner acceptance. */
  readonly pendingGitConfigChange?: AgentChatPendingGitConfigChange | null;
};

type JournalFile = {
  version: typeof AGENT_CHAT_JOURNAL_VERSION;
  sessions: AgentChatSession[];
};

const locks = new Map<string, Promise<void>>();

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(
    key,
    prev.then(() => next)
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

export function normalizeAgentChatSessionStatus(raw: unknown): AgentChatSessionStatus {
  if (raw === "waiting_approval" || raw === "blocked" || raw === "idle") return raw;
  if (raw === "working" || raw === "running") return "working";
  if (raw === "done" || raw === "ended") return "done";
  return "idle";
}

function normalizePolicyDecision(raw: unknown): AgentChatPolicyDecision | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as { outcome?: unknown; ruleId?: unknown };
  if (row.outcome !== "allowed" && row.outcome !== "parked" && row.outcome !== "blocked") {
    return null;
  }
  return {
    outcome: row.outcome,
    ruleId: typeof row.ruleId === "string" && row.ruleId.trim() ? row.ruleId.trim() : null,
  };
}

function normalizeStringList(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const labels = raw
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
  return labels.length > 0 ? labels : null;
}

function normalizeOptionalString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function normalizeBrowserCapture(raw: unknown): AgentChatBrowserCapture | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.html !== "string") return null;
  const mimeType: "image/png" | "image/jpeg" =
    row.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
  const pngBase64 = typeof row.pngBase64 === "string" ? row.pngBase64 : "";
  const filename =
    typeof row.filename === "string" && row.filename.trim()
      ? row.filename.trim()
      : mimeType === "image/jpeg"
        ? "preview-capture.jpg"
        : "preview-capture.png";
  const dataUrl =
    typeof row.dataUrl === "string" && row.dataUrl.startsWith("data:image/")
      ? row.dataUrl
      : pngBase64
        ? `data:${mimeType};base64,${pngBase64}`
        : undefined;
  return {
    id: row.id,
    at: typeof row.at === "string" && row.at ? row.at : nowIso(),
    url: typeof row.url === "string" ? row.url : "",
    selector: typeof row.selector === "string" ? row.selector : "",
    html: row.html,
    css: typeof row.css === "string" ? row.css : "",
    mimeType,
    filename,
    ...(dataUrl ? { dataUrl } : {}),
    pngBase64,
  };
}

function normalizeCommandResult(raw: unknown): AgentChatSession["lastCommandResult"] {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const kind =
    row.kind === "setup" || row.kind === "check" || row.kind === "shell" ? row.kind : null;
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (!kind || !command) return null;
  const exitCode =
    typeof row.exitCode === "number" && Number.isInteger(row.exitCode) ? row.exitCode : null;
  const signal = typeof row.signal === "string" && row.signal.trim() ? row.signal.trim() : null;
  return {
    kind,
    command,
    exitCode,
    signal,
    output: typeof row.output === "string" ? row.output.slice(0, 8000) : "",
    passed: exitCode === 0 && !signal,
    at: typeof row.at === "string" && row.at.trim() ? row.at.trim() : new Date().toISOString(),
  };
}

function normalizeRunnerKind(raw: unknown): AgentChatRunnerKind | null {
  return raw === "remote" || raw === "local_fallback" ? raw : null;
}

export function normalizeAgentChatChange(raw: unknown): AgentChatChange {
  const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const status: AgentChatChange["status"] =
    item.status === "added" ||
    item.status === "removed" ||
    item.status === "changed" ||
    item.status === "renamed"
      ? item.status
      : "changed";
  const kind: AgentChatChangeKind =
    item.kind === "binary" || item.kind === "too_large" || item.kind === "text"
      ? item.kind
      : "text";
  const authoredBy: AgentChatChangeAuthor | null =
    item.authoredBy === "agent" || item.authoredBy === "person" ? item.authoredBy : null;
  return {
    path: typeof item.path === "string" ? item.path : "",
    status,
    diff: typeof item.diff === "string" ? item.diff : "",
    kind,
    renamedFrom: normalizeOptionalString(item.renamedFrom),
    authoredBy,
  };
}

export function normalizeAgentChatActivity(raw: unknown): AgentChatActivity {
  const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kind =
    row.kind === "thought" || row.kind === "tool" || row.kind === "status" || row.kind === "reply"
      ? row.kind
      : "status";
  return {
    id: typeof row.id === "string" && row.id ? row.id : newId("act"),
    kind,
    title: typeof row.title === "string" ? row.title : "",
    detail: typeof row.detail === "string" ? row.detail : "",
    at: typeof row.at === "string" && row.at ? row.at : nowIso(),
    policyDecision: normalizePolicyDecision(row.policyDecision),
    taintLabels: normalizeStringList(row.taintLabels),
    wormEntryId: normalizeOptionalString(row.wormEntryId),
    checkpointRef: normalizeOptionalString(row.checkpointRef),
  };
}

function normalizePendingPermission(raw: unknown): AgentChatPendingPermission | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  const decision =
    row.decision === "allow-once" || row.decision === "reject-once" ? row.decision : null;
  return {
    id: row.id,
    prompt: typeof row.prompt === "string" ? row.prompt : "",
    createdAt: typeof row.createdAt === "string" && row.createdAt ? row.createdAt : nowIso(),
    argumentDigest: normalizeOptionalString(row.argumentDigest),
    wormEntryId: normalizeOptionalString(row.wormEntryId),
    argumentsJson: normalizeOptionalString(row.argumentsJson),
    decision,
    decidedBy: normalizeOptionalString(row.decidedBy),
    decidedAt: normalizeOptionalString(row.decidedAt),
    decidingAt: normalizeOptionalString(row.decidingAt),
    delivery: row.delivery === "sent" || row.delivery === "applied" ? row.delivery : null,
  };
}

export function normalizeAgentChatSession(raw: unknown): AgentChatSession {
  const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const messages: AgentChatMessage[] = Array.isArray(row.messages)
    ? row.messages
        .filter((message) => message && typeof message === "object")
        .map((message) => {
          const item = message as Record<string, unknown>;
          const role: AgentChatMessageRole =
            item.role === "operator" || item.role === "agent" || item.role === "system"
              ? item.role
              : "system";
          const sources = normalizeTurnSources(item.sources);
          return {
            id: typeof item.id === "string" && item.id ? item.id : newId("msg"),
            role,
            text: typeof item.text === "string" ? item.text : "",
            at: typeof item.at === "string" && item.at ? item.at : nowIso(),
            ...(sources ? { sources } : {}),
          };
        })
    : [];
  const activity: AgentChatActivity[] = Array.isArray(row.activity)
    ? row.activity.map((item) => normalizeAgentChatActivity(item))
    : [];
  const changes: AgentChatChange[] = Array.isArray(row.changes)
    ? row.changes
        .filter((change) => change && typeof change === "object")
        .map((change) => normalizeAgentChatChange(change))
    : [];
  const queued: AgentChatQueuedPrompt[] = Array.isArray(row.queued)
    ? row.queued
        .filter((prompt) => prompt && typeof prompt === "object")
        .map((prompt) => {
          const item = prompt as Record<string, unknown>;
          const senderUserId = normalizeOptionalString(item.senderUserId);
          return {
            id: typeof item.id === "string" && item.id ? item.id : newId("q"),
            text: typeof item.text === "string" ? item.text : "",
            at: typeof item.at === "string" && item.at ? item.at : nowIso(),
            ...(senderUserId ? { senderUserId } : {}),
            ...(item.senderIsAdmin === true ? { senderIsAdmin: true } : {}),
          };
        })
    : [];
  return {
    id: typeof row.id === "string" && row.id ? row.id : newId("acs"),
    title: typeof row.title === "string" ? row.title : "Agent Chat session",
    status: normalizeAgentChatSessionStatus(row.status),
    permissionPolicy: "approval-required",
    codingAgent: normalizeOptionalString(row.codingAgent),
    providerId: normalizeOptionalString(row.providerId),
    providerLabel: normalizeOptionalString(row.providerLabel),
    modelId: normalizeOptionalString(row.modelId),
    reason: normalizeOptionalString(row.reason),
    createdByUserId: normalizeOptionalString(row.createdByUserId),
    createdAt: typeof row.createdAt === "string" && row.createdAt ? row.createdAt : nowIso(),
    updatedAt: typeof row.updatedAt === "string" && row.updatedAt ? row.updatedAt : nowIso(),
    messages,
    pendingPermission: normalizePendingPermission(row.pendingPermission),
    workspaceLabel: normalizeOptionalString(row.workspaceLabel),
    activity,
    changes,
    queued,
    checkpointRef: normalizeOptionalString(row.checkpointRef),
    lastPermissionDecision: (() => {
      const raw = row.lastPermissionDecision;
      if (!raw || typeof raw !== "object") return null;
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== "string" || !item.id) return null;
      if (item.decision !== "allow-once" && item.decision !== "reject-once") return null;
      return {
        id: item.id,
        decision: item.decision,
        decidedBy: typeof item.decidedBy === "string" ? item.decidedBy : "",
        decidedAt: typeof item.decidedAt === "string" ? item.decidedAt : nowIso(),
        argumentDigest: normalizeOptionalString(item.argumentDigest),
      };
    })(),
    runnerKind: normalizeRunnerKind(row.runnerKind),
    hostLabel: normalizeOptionalString(row.hostLabel),
    pullRequest: normalizeAgentChatPullRequest(row.pullRequest),
    lastCommandResult: normalizeCommandResult(row.lastCommandResult),
    previewUrl: normalizeOptionalString(row.previewUrl),
    lastBrowserCapture: normalizeBrowserCapture(row.lastBrowserCapture),
    browserCaptures: Array.isArray(row.browserCaptures)
      ? row.browserCaptures
          .map((item) => normalizeBrowserCapture(item))
          .filter((item): item is AgentChatBrowserCapture => item !== null)
      : [],
    handoffFromSessionId: normalizeOptionalString(row.handoffFromSessionId),
    parentSessionId: normalizeOptionalString(row.parentSessionId),
    repository: normalizeAgentChatRepository(row.repository, { env: process.env }),
    archivedAt: normalizeOptionalString(row.archivedAt),
    deletedAt: normalizeOptionalString(row.deletedAt),
    runnerId: normalizeOptionalString(row.runnerId),
    projectId: normalizeOptionalString(row.projectId),
    localOnly: row.localOnly === true,
    usedPrivateNote: row.usedPrivateNote === true,
    memoryEnabled: row.memoryEnabled !== false,
    runnerEventSeq:
      typeof row.runnerEventSeq === "number" && Number.isFinite(row.runnerEventSeq)
        ? row.runnerEventSeq
        : 0,
    keySource: row.keySource === "org" ? "org" : null,
    turnStopRequestedAt: normalizeOptionalString(row.turnStopRequestedAt),
    pendingTurnSources: normalizeTurnSources(row.pendingTurnSources) ?? null,
    pendingGitConfigChange: normalizePendingGitConfigChange(row.pendingGitConfigChange),
  };
}

function normalizePendingGitConfigChange(raw: unknown): AgentChatPendingGitConfigChange | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const pendingConfigHash =
    typeof row.pendingConfigHash === "string" ? row.pendingConfigHash.trim() : "";
  if (!pendingConfigHash) return null;
  const changedSettings: AgentChatPendingGitConfigSetting[] = [];
  if (Array.isArray(row.changedSettings)) {
    for (const item of row.changedSettings) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.key !== "string" || !entry.key.trim()) continue;
      changedSettings.push({
        key: entry.key.trim(),
        before: typeof entry.before === "string" ? entry.before : null,
        after: typeof entry.after === "string" ? entry.after : null,
      });
    }
  }
  return {
    reason: typeof row.reason === "string" ? row.reason : "Local git config changed.",
    pendingConfigHash,
    changedSettings,
    detectedAt:
      typeof row.detectedAt === "string" && row.detectedAt.trim() ? row.detectedAt : nowIso(),
  };
}

function normalizeTurnSources(raw: unknown): TurnSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const sources: TurnSource[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.n !== "number" || !Number.isFinite(row.n)) continue;
    if (typeof row.notePath !== "string" || !row.notePath.trim()) continue;
    sources.push({
      n: row.n,
      notePath: row.notePath.trim(),
      title: typeof row.title === "string" ? row.title : "",
      page: typeof row.page === "number" && Number.isFinite(row.page) ? row.page : null,
      ...(typeof row.location === "string" && row.location.trim()
        ? { location: row.location.trim() }
        : {}),
      snippet: typeof row.snippet === "string" ? row.snippet : "",
      ...(row.fromScan === true ? { fromScan: true } : {}),
    });
  }
  return sources;
}

export const resolveAgentSessionJournalPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-sessions.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function journalEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? process.env;
}

function threadPathFor(journalPath: string, sessionId: string): string {
  return join(dirname(journalPath), "agent-sessions", `${sessionId}.json`);
}

function journalOrgId(path: string, env: NodeJS.ProcessEnv): string | null {
  return orgIdFromStatePath(path, env.CLAWQL_HOME?.trim() || resolveStateHome(env));
}

function threadPrefixFor(journalPath: string, env: NodeJS.ProcessEnv): string {
  const home = resolveStateHome(env);
  const dir = relativeStatePath(journalPath, home).replace(/\/agent-sessions\.json$/, "");
  return `${dir}/agent-sessions/`;
}

function threadIdFromRel(rel: string, prefix: string): string | null {
  if (!rel.startsWith(prefix) || !rel.endsWith(".json")) return null;
  const id = rel.slice(prefix.length, -".json".length);
  return isSafeAgentSessionId(id) ? id : null;
}

function isThreadTombstone(row: Record<string, unknown>): boolean {
  return row.deleted === true && typeof row.encryptedSecrets !== "string";
}

async function listThreadIds(journalPath: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const prefix = threadPrefixFor(journalPath, env);
  const orgId = journalOrgId(journalPath, env);
  const rels = orgId
    ? await listPostgresJsonStatePathsForOrg(orgId, env)
    : await listPostgresJsonStatePaths(env);
  const ids: string[] = [];
  for (const rel of rels) {
    const id = threadIdFromRel(rel, prefix);
    if (id) ids.push(id);
  }
  return ids;
}

async function readThreadSession(
  journalPath: string,
  sessionId: string,
  env: NodeJS.ProcessEnv
): Promise<AgentChatSession | null> {
  if (!isSafeAgentSessionId(sessionId)) return null;
  const row = await readJsonObjectFile(threadPathFor(journalPath, sessionId), env);
  if (!row || isThreadTombstone(row)) return null;
  const orgId = journalOrgId(journalPath, env);
  return normalizeAgentChatSession(decryptAgentSessionThread(row, orgId, env));
}

async function readJournal(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<JournalFile> {
  if (shouldUsePostgresJsonState(path, env)) {
    const ids = await listThreadIds(path, env);
    const sessions: AgentChatSession[] = [];
    for (const id of ids) {
      const session = await readThreadSession(path, id, env);
      if (session) sessions.push(session);
    }
    return { version: AGENT_CHAT_JOURNAL_VERSION, sessions };
  }
  const parsed = await readJsonObjectFile(path, env);
  if (!parsed) return { version: AGENT_CHAT_JOURNAL_VERSION, sessions: [] };
  if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.sessions)) {
    throw new Error(`corrupt agent session journal: ${path}`);
  }
  return {
    version: AGENT_CHAT_JOURNAL_VERSION,
    sessions: parsed.sessions.map((session) => {
      const row =
        session && typeof session === "object" ? (session as Record<string, unknown>) : {};
      if (typeof row.encryptedSecrets === "string") {
        return normalizeAgentChatSession(
          decryptAgentSessionThread(row, journalOrgId(path, env), env)
        );
      }
      return normalizeAgentChatSession(session);
    }),
  };
}

async function persistJournal(
  path: string,
  sessions: AgentChatSession[],
  env: NodeJS.ProcessEnv,
  previous: readonly AgentChatSession[] = []
): Promise<void> {
  const orgId = journalOrgId(path, env);
  const normalized = sessions.map((session) => normalizeAgentChatSession(session));
  if (shouldUsePostgresJsonState(path, env)) {
    const prevById = new Map(previous.map((session) => [session.id, session]));
    const nextIds = normalized.map((session) => session.id);
    for (const session of normalized) {
      const before = prevById.get(session.id);
      if (before && JSON.stringify(before) === JSON.stringify(session)) continue;
      await updateJsonObject(
        threadPathFor(path, session.id),
        (current) => {
          if (current && before && current.deleted !== true) {
            const latest = normalizeAgentChatSession(
              decryptAgentSessionThread(current, orgId, env)
            );
            if (JSON.stringify(latest) !== JSON.stringify(before)) {
              throw new Error("agent-session conflict");
            }
          } else if (current && !before && current.deleted !== true) {
            throw new Error("agent-session conflict");
          }
          return encryptAgentSessionThread(
            session as unknown as Record<string, unknown>,
            orgId,
            env
          );
        },
        env
      );
    }
    const nextIdSet = new Set(nextIds);
    for (const before of previous) {
      if (nextIdSet.has(before.id)) continue;
      await updateJsonObject(
        threadPathFor(path, before.id),
        () => ({
          version: AGENT_CHAT_JOURNAL_VERSION,
          kind: AGENT_SESSION_THREAD_KIND,
          id: before.id,
          deleted: true,
        }),
        env
      );
    }
    return;
  }
  await updateJsonObject(
    path,
    () => ({
      version: AGENT_CHAT_JOURNAL_VERSION,
      sessions: normalized,
    }),
    env
  );
}

export function isAgentChatSessionListed(
  session: AgentChatSession,
  opts: { readonly includeArchived?: boolean; readonly includeDeleted?: boolean } = {}
): boolean {
  if (session.deletedAt && !opts.includeDeleted) return false;
  if (session.archivedAt && !opts.includeArchived) return false;
  return true;
}

export const listAgentChatSessionsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** When true, include soft-archived sessions. Deleted sessions stay hidden unless includeDeleted. */
  readonly includeArchived?: boolean;
  /** Test / recovery only — default list never returns soft-deleted rows. */
  readonly includeDeleted?: boolean;
}): Effect.Effect<readonly AgentChatSession[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const journal = yield* Effect.tryPromise({
      try: () => readJournal(path, journalEnv(input.env)),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const visible = journal.sessions.filter((session) =>
      isAgentChatSessionListed(session, {
        includeArchived: input.includeArchived === true,
        includeDeleted: input.includeDeleted === true,
      })
    );
    return sortAgentChatSessionsByAttention(visible);
  });

function runnerQueuedDrainRowLooksEligible(
  row: Record<string, unknown>,
  runnerId: string
): boolean {
  const bound = typeof row.runnerId === "string" ? row.runnerId.trim() : "";
  if (!bound || bound !== runnerId.trim()) return false;
  const status = normalizeAgentChatSessionStatus(row.status);
  if (status === "working" || status === "waiting_approval") return false;
  if (typeof row.queuedCount === "number" && Number.isFinite(row.queuedCount)) {
    return row.queuedCount > 0;
  }
  if (Array.isArray(row.queued)) {
    return row.queued.length > 0;
  }
  return typeof row.encryptedSecrets === "string";
}

async function listRunnerHostedQueuedDrainSessions(
  journalPath: string,
  runnerId: string,
  env: NodeJS.ProcessEnv,
  opts: { readonly includeArchived?: boolean }
): Promise<AgentChatSession[]> {
  const target = runnerId.trim();
  if (!target) return [];
  const orgId = journalOrgId(journalPath, env);
  const sessions: AgentChatSession[] = [];
  if (shouldUsePostgresJsonState(journalPath, env)) {
    const ids = await listThreadIds(journalPath, env);
    for (const id of ids) {
      const row = await readJsonObjectFile(threadPathFor(journalPath, id), env);
      if (!row || isThreadTombstone(row)) continue;
      const record = row as Record<string, unknown>;
      if (!runnerQueuedDrainRowLooksEligible(record, target)) continue;
      const session = await readThreadSession(journalPath, id, env);
      if (!session) continue;
      if (
        !isAgentChatSessionListed(session, {
          includeArchived: opts.includeArchived === true,
        })
      ) {
        continue;
      }
      if ((session.queued?.length ?? 0) === 0) continue;
      sessions.push(session);
    }
    return sessions;
  }
  const parsed = await readJsonObjectFile(journalPath, env);
  if (!parsed || !Array.isArray(parsed.sessions)) return [];
  for (const raw of parsed.sessions) {
    const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (!row) continue;
    if (!runnerQueuedDrainRowLooksEligible(row, target)) continue;
    const session = normalizeAgentChatSession(
      typeof row.encryptedSecrets === "string" ? decryptAgentSessionThread(row, orgId, env) : row
    );
    if (
      !isAgentChatSessionListed(session, {
        includeArchived: opts.includeArchived === true,
      })
    ) {
      continue;
    }
    if ((session.queued?.length ?? 0) === 0) continue;
    sessions.push(session);
  }
  return sessions;
}

/** Runner check-in drain: load only this computer's threads that still have queued prompts. */
export const listRunnerHostedQueuedDrainSessionsEffect = (input: {
  readonly orgId?: string | null;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly includeArchived?: boolean;
}): Effect.Effect<readonly AgentChatSession[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const rows = yield* Effect.tryPromise({
      try: () =>
        listRunnerHostedQueuedDrainSessions(path, input.runnerId, journalEnv(input.env), {
          includeArchived: input.includeArchived === true,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return sortAgentChatSessionsByAttention(rows);
  });

export const getAgentChatSessionEffect = (input: {
  readonly id: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly includeDeleted?: boolean;
}): Effect.Effect<AgentChatSession | null, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const env = journalEnv(input.env);
    const session = yield* Effect.tryPromise({
      try: async () => {
        if (shouldUsePostgresJsonState(path, env)) {
          return readThreadSession(path, input.id, env);
        }
        const journal = await readJournal(path, env);
        return journal.sessions.find((row) => row.id === input.id) ?? null;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // Archived threads stay openable by id; soft-deleted threads are gone from get
    // unless the runner channel still needs the row for cleanup.
    if (!session) return null;
    if (session.deletedAt && input.includeDeleted !== true) return null;
    return session;
  });

/** One Postgres thread row, including a soft-deleted thread. File mode returns null. */
export const readAgentChatSessionRowEffect = (input: {
  readonly id: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const env = journalEnv(input.env);
    if (!shouldUsePostgresJsonState(path, env)) return null;
    return yield* Effect.tryPromise({
      try: () => readThreadSession(path, input.id, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Write one Postgres thread row. Fails with `agent-session conflict` when the
 * stored row no longer matches `before`.
 */
export const writeAgentChatSessionRowEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly before: AgentChatSession | null;
  readonly next: AgentChatSession;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const env = journalEnv(input.env);
    if (!shouldUsePostgresJsonState(path, env)) {
      return yield* Effect.fail(new Error("thread row writes require Postgres state"));
    }
    const orgId = journalOrgId(path, env);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          threadPathFor(path, input.next.id),
          (current) => {
            if (current && current.deleted !== true) {
              const latest = normalizeAgentChatSession(
                decryptAgentSessionThread(current, orgId, env)
              );
              if (!input.before || JSON.stringify(latest) !== JSON.stringify(input.before)) {
                throw new Error("agent-session conflict");
              }
            } else if (input.before) {
              throw new Error("agent-session conflict");
            }
            return encryptAgentSessionThread(
              input.next as unknown as Record<string, unknown>,
              orgId,
              env
            );
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const mutateAgentChatJournalEffect = <A>(input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly mutate: (sessions: AgentChatSession[]) => {
    readonly sessions: AgentChatSession[];
    readonly result: A;
  };
}): Effect.Effect<A, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const env = journalEnv(input.env);
    return yield* Effect.tryPromise({
      try: async () => {
        if (shouldUsePostgresJsonState(path, env)) {
          for (let attempt = 0; attempt < 50; attempt++) {
            const journal = await readJournal(path, env);
            const next = input.mutate([...journal.sessions]);
            try {
              await persistJournal(path, next.sessions, env, journal.sessions);
              return next.result;
            } catch (cause) {
              if (cause instanceof Error && cause.message === "agent-session conflict") continue;
              throw cause;
            }
          }
          throw new Error("agent session update conflicted too many times");
        }
        return withLock(path, async () => {
          const journal = await readJournal(path, env);
          const next = input.mutate([...journal.sessions]);
          await persistJournal(path, next.sessions, env, journal.sessions);
          return next.result;
        });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Permanently remove a thread record (`Dashboard/agent-sessions/<sessionId>.json`)
 * and its index entry in `Dashboard/agent-sessions.json` (both Postgres and file
 * mode) once its 30-day soft-delete retention window has elapsed (T35 Decision 8).
 */
export const hardDeleteAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (!isSafeAgentSessionId(input.sessionId)) return false;
    const path = yield* resolveAgentSessionJournalPathEffect({
      orgId: input.orgId,
      env: input.env,
    });
    const env = journalEnv(input.env);
    return yield* Effect.tryPromise({
      try: async () => {
        const threadPath = threadPathFor(path, input.sessionId);
        if (shouldUsePostgresJsonState(path, env)) {
          const deletedRow = await deletePostgresJsonObject(threadPath, env);
          // Review Fix 7: perform any legacy `Dashboard/agent-sessions.json` index
          // filtering atomically inside `updateJsonObject` (using the live `current`
          // row under lock/CAS) so concurrent thread writes are never lost.
          const existingIndex = await readJsonObjectFile(path, env);
          if (existingIndex) {
            await updateJsonObject(
              path,
              (current) => {
                if (!current) return { version: AGENT_CHAT_JOURNAL_VERSION, sessions: [] };
                const nextIndex: Record<string, unknown> = { ...current };
                if (Array.isArray(current.sessions)) {
                  nextIndex.sessions = current.sessions.filter((entry) => {
                    if (!entry || typeof entry !== "object") return true;
                    return (entry as { id?: unknown }).id !== input.sessionId;
                  });
                }
                if (Array.isArray(current.sessionIds)) {
                  nextIndex.sessionIds = current.sessionIds.filter((id) => id !== input.sessionId);
                }
                return nextIndex;
              },
              env
            );
          }
          await rm(threadPath, { force: true }).catch(() => undefined);
          return deletedRow;
        }

        // File mode: filter `Dashboard/agent-sessions.json` atomically inside `updateJsonObject`.
        let existedInIndex = false;
        const existingFileIndex = await readJsonObjectFile(path, env);
        if (existingFileIndex) {
          await updateJsonObject(
            path,
            (current) => {
              existedInIndex = false;
              if (!current || !Array.isArray(current.sessions)) {
                return current ?? { version: AGENT_CHAT_JOURNAL_VERSION, sessions: [] };
              }
              const remaining = current.sessions.filter((entry) => {
                if (!entry || typeof entry !== "object") return true;
                return (entry as { id?: unknown }).id !== input.sessionId;
              });
              existedInIndex = remaining.length !== current.sessions.length;
              return {
                ...current,
                version: AGENT_CHAT_JOURNAL_VERSION,
                sessions: remaining,
              };
            },
            env
          );
        }
        const deletedThreadFile = await deleteJsonObjectFile(threadPath, env);
        return existedInIndex || deletedThreadFile;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/** Enumerate org IDs (or `null` for root single-tenant) that currently have agent session state. */
export const listOrgsWithAgentSessionsEffect = (input?: {
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly (string | null)[], Error> =>
  Effect.tryPromise({
    try: async () => {
      const env = journalEnv(input?.env);
      const home = resolveStateHome(env);
      const found = new Set<string | null>();
      if (
        stateSystemDatabaseUrl(env) &&
        shouldUsePostgresJsonState(join(home, "Dashboard", "agent-sessions.json"), env)
      ) {
        const rels = await listPostgresJsonStatePaths(env);
        for (const rel of rels) {
          const orgMatch =
            /^orgs\/([^/]+)\/Dashboard\/agent-sessions(?:\.json|\/[^/]+\.json)$/.exec(rel);
          if (orgMatch?.[1]) {
            found.add(orgMatch[1]);
          } else if (/^Dashboard\/agent-sessions(?:\.json|\/[^/]+\.json)$/.test(rel)) {
            found.add(null);
          }
        }
        return [...found];
      }
      // File mode: scan `$CLAWQL_HOME/orgs/*` and root `$CLAWQL_HOME`.
      try {
        const orgEntries = await readdir(join(home, "orgs"));
        for (const org of orgEntries) {
          if (org && !org.startsWith(".")) found.add(org);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      const rootJournal = await readJsonObjectFile(
        join(home, "Dashboard", "agent-sessions.json"),
        env
      ).catch(() => null);
      if (rootJournal) found.add(null);
      return [...found];
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export function createAgentChatSession(input: {
  readonly title: string;
  readonly codingAgent: string | null;
  readonly providerId: string | null;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly repository?: AgentChatRepositoryBinding | null;
  readonly createdByUserId?: string | null;
  readonly parentSessionId?: string | null;
  readonly memoryEnabled?: boolean;
}): AgentChatSession {
  const at = nowIso();
  return {
    id: newId("acs"),
    title: input.title,
    status: "idle",
    permissionPolicy: "approval-required",
    codingAgent: input.codingAgent,
    providerId: input.providerId,
    providerLabel: input.providerLabel,
    modelId: input.modelId,
    reason: null,
    createdByUserId: input.createdByUserId?.trim() || null,
    createdAt: at,
    updatedAt: at,
    messages: [],
    pendingPermission: null,
    workspaceLabel: null,
    activity: [],
    changes: [],
    queued: [],
    checkpointRef: null,
    lastPermissionDecision: null,
    runnerKind: null,
    hostLabel: null,
    pullRequest: null,
    lastCommandResult: null,
    previewUrl: null,
    lastBrowserCapture: null,
    browserCaptures: [],
    handoffFromSessionId: null,
    parentSessionId: input.parentSessionId?.trim() || null,
    repository: input.repository ?? null,
    archivedAt: null,
    deletedAt: null,
    runnerId: null,
    projectId: null,
    localOnly: false,
    usedPrivateNote: false,
    memoryEnabled: input.memoryEnabled !== false,
    keySource: null,
    turnStopRequestedAt: null,
    pendingTurnSources: null,
  };
}

export function appendAgentChatActivity(
  session: AgentChatSession,
  kind: AgentChatActivityKind,
  title: string,
  detail: string,
  fields: {
    readonly policyDecision?: AgentChatPolicyDecision | null;
    readonly taintLabels?: readonly string[] | null;
    readonly wormEntryId?: string | null;
    readonly checkpointRef?: string | null;
  } = {}
): AgentChatSession {
  const at = nowIso();
  const activity = session.activity ?? [];
  return {
    ...session,
    updatedAt: at,
    activity: [
      ...activity,
      {
        id: newId("act"),
        kind,
        title,
        detail: detail.slice(0, 4_000),
        at,
        policyDecision: fields.policyDecision ?? null,
        taintLabels: fields.taintLabels ?? null,
        wormEntryId: fields.wormEntryId ?? null,
        checkpointRef: fields.checkpointRef ?? null,
      },
    ],
  };
}

export function appendAgentChatMessage(
  session: AgentChatSession,
  role: AgentChatMessageRole,
  text: string,
  options?: { readonly sources?: readonly TurnSource[] }
): AgentChatSession {
  const at = nowIso();
  const sources = options?.sources && options.sources.length > 0 ? [...options.sources] : undefined;
  return {
    ...session,
    updatedAt: at,
    messages: [
      ...session.messages,
      { id: newId("msg"), role, text, at, ...(sources ? { sources } : {}) },
    ],
  };
}

export function replaceAgentChatSession(
  sessions: AgentChatSession[],
  next: AgentChatSession
): AgentChatSession[] {
  const index = sessions.findIndex((session) => session.id === next.id);
  if (index < 0) return [next, ...sessions];
  const copy = [...sessions];
  copy[index] = next;
  return copy;
}

export function sessionRowStatus(session: AgentChatSession): {
  readonly status: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly active: boolean;
} {
  if (session.status === "waiting_approval") {
    return { status: "Waiting on a person", tone: "warn", active: true };
  }
  if (session.status === "blocked") {
    return { status: "Blocked call", tone: "danger", active: false };
  }
  if (session.status === "working") {
    return { status: "Working", tone: "ok", active: true };
  }
  if (session.status === "done") {
    return { status: "Done", tone: "neutral", active: false };
  }
  return { status: "Idle", tone: "neutral", active: false };
}

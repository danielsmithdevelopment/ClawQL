import {
  blocksSession,
  classifyOperationRisk,
  decidePendingExecution,
  liftPendingBlock,
  listPendingExecutionIdsEffect,
  loadPendingExecution,
  mandateIdempotencyKey,
  NATIVE_TOOL_POLICY,
  operationRiskEnforceEnabledEffect,
  OUTCOME_UNKNOWN_ATTENTION_MS,
  pendingTtlHours,
  readOperationRiskConfigEffect,
  redriveOutcomeUnknownWithKey,
  resolvePendingOutcomeUnknown,
  type OperationRisk,
  type OutcomeUnknownResolve,
  type PendingExecutionRecord,
} from "clawql-api";
import {
  approveSourceEffect,
  getPendingSourcesDir,
  pendingSourceTtlHoursEffect,
  readPendingSourceEffect,
} from "clawql-api/sources";
import { Effect } from "effect";
import { readdir } from "node:fs/promises";

import {
  APPROVAL_POLICIES,
  type ApprovalPolicyRow,
  REVIEW_ITEMS,
  type ReviewBlock,
  type ReviewChangeDetail,
  type ReviewItem,
} from "@/lib/managed/fixtures-ops";
import { readManagedDataSource, resolveWithFallbackEffect } from "@/lib/managed/data-source";
import {
  canAccessAgentChatSession,
  loadPrivateAgentChatThreadIdsEffect,
  sessionUsesPrivateNotes,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";
import type { AuditActionName } from "@/lib/managed/live/audit-chain";
import { auditOrKeep, auditRequired } from "@/lib/managed/live/agent-chat-turn/save";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";

function relativeTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso;
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr} hr ago`;
  return `${Math.round(hr / 24)} days ago`;
}

function expiresLine(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return "No expiry";
  if (ms <= 0) return "Expired";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `Expires in ${min} min`;
  return `Expires in ${Math.round(min / 60)} hr`;
}

const listPendingSourceIdsEffect = (home?: string): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const names = await readdir(getPendingSourcesDir(home));
        return names
          .filter((n) => n.startsWith("psp_") && n.endsWith(".json"))
          .map((n) => n.slice(0, -".json".length));
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

const SECRET_ARGUMENT_RE =
  /pass(word|phrase)|secret|token|api[-_]?key|private[-_]?key|credential|authorization|cookie/i;

/** Arguments as an approver sees them. Secret values and the text of private notes are hidden. */
function approverArgumentsJson(record: PendingExecutionRecord): string {
  const privateNote = record.args.visibility === "private";
  return JSON.stringify(
    record.args,
    (key, value: unknown) => {
      if (typeof value === "string" && key !== "visibility" && privateNote) {
        return "[hidden: private note]";
      }
      return SECRET_ARGUMENT_RE.test(key) && value != null ? "[hidden]" : value;
    },
    2
  );
}

/** In words, what counts as the session that asked. */
function sessionInWords(record: PendingExecutionRecord): string | null {
  const { requester } = record;
  if (!requester) return null;
  if (requester.tokenUse === "agent-chat-turn") return "this chat thread";
  if (requester.keyId?.startsWith("cqk_")) return "every session that uses this API key";
  if (requester.keyId || requester.sub) return "every session with this sign-in";
  return "this session";
}

function changeDetail(record: PendingExecutionRecord, canApprove: boolean): ReviewChangeDetail {
  return {
    tool: record.operationId.replace(/^native\./, ""),
    argumentsJson: canApprove ? approverArgumentsJson(record) : null,
    riskLevel: record.risk.level,
    riskReason: record.risk.reason,
    blockCovers: sessionInWords(record),
  };
}

function hoursLabel(hours: number): string {
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

function policyColumns(
  policy: OperationRisk["policy"],
  blockedNote?: string
): Omit<ApprovalPolicyRow, "id" | "when" | "whenDetail"> {
  const blocked = policy === "block";
  const mandate = policy === "mandate";
  return {
    who: blocked ? "Always blocked" : mandate ? "Org approvers" : "Automatic",
    approvals: blocked ? "—" : mandate ? "1" : "None",
    securityKey: blocked ? "—" : mandate ? "Required" : "Not needed",
    waits: mandate ? hoursLabel(pendingTtlHours()) : "—",
    blocked: blocked || undefined,
    blockedNote: blocked ? blockedNote : undefined,
  };
}

function policyRow(input: {
  readonly id: string;
  readonly when: string;
  readonly whenDetail: string;
  readonly policy: OperationRisk["policy"];
  readonly blockedNote: string;
}): ApprovalPolicyRow {
  return {
    id: input.id,
    when: input.when,
    whenDetail: input.whenDetail,
    ...policyColumns(input.policy, input.blockedNote),
  };
}

/**
 * The rules that apply when the org has set none. Each row asks the same classifier that decides
 * a real call, so the list cannot drift from what the gateway does.
 */
function defaultApprovalPolicies(sourceTtlHours: number): ApprovalPolicyRow[] {
  const samples = [
    { id: "read", when: "Reading data", detail: "GET, HEAD and GraphQL queries", method: "GET" },
    {
      id: "write",
      when: "Creating or changing data",
      detail: "POST, PUT, PATCH and GraphQL mutations",
      method: "POST",
    },
    { id: "delete", when: "Deleting data", detail: "DELETE", method: "DELETE" },
    {
      id: "mcp",
      when: "Tools from a connected MCP server",
      detail: "Unless an admin has marked the server as trusted",
      method: "MCP",
    },
    {
      id: "other",
      when: "Anything else",
      detail: "Calls with no clear sign that they only read",
      method: "OTHER",
    },
  ] as const;
  const waitingTools = Object.entries(NATIVE_TOOL_POLICY)
    .filter(([, policy]) => policy.kind === "destructive" || policy.requireMandatePark === true)
    .map(([name]) => name)
    .sort();
  const calls = samples.map((sample) => {
    const risk = classifyOperationRisk({
      operation: {
        id: sample.id,
        method: sample.method,
        path: "/",
        flatPath: "",
        description: "",
        resource: "",
        parameters: {},
        scopes: [],
      },
      trustedMcpSourceIds: new Set(),
    });
    return policyRow({
      id: `pol_default_${sample.id}`,
      when: sample.when,
      whenDetail: sample.detail,
      policy: risk.policy,
      blockedNote: "Blocked unless an admin allows a single operation.",
    });
  });
  return [
    ...calls,
    policyRow({
      id: "pol_default_tools",
      when: "Built-in tools that send, run or schedule something",
      whenDetail: waitingTools.join(", "),
      policy: "mandate",
      blockedNote: "",
    }),
    {
      ...policyRow({
        id: "pol_default_source",
        when: "A new source an agent proposes",
        whenDetail: "The source is added only after approval",
        policy: "mandate",
        blockedNote: "",
      }),
      waits: hoursLabel(sourceTtlHours),
    },
  ];
}

function overridePolicies(
  overrides: Readonly<
    Record<
      string,
      {
        readonly policy: OperationRisk["policy"];
        readonly level?: string;
        readonly reason: string;
      }
    >
  >
): ApprovalPolicyRow[] {
  return Object.entries(overrides).map(([id, override]) =>
    policyRow({
      id: `pol_${id}`,
      when: id,
      whenDetail: override.level ? `${override.level} risk` : override.reason,
      policy: override.policy,
      blockedNote: override.reason,
    })
  );
}

export const listManagedReviewEffect = (
  input: {
    readonly orgId?: string | null;
    readonly actorUserId?: string | null;
    readonly isAdmin?: boolean;
    readonly canApprove?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<{
  readonly items: ReviewItem[];
  readonly blocks: ReviewBlock[];
  readonly policies: ApprovalPolicyRow[];
  readonly source: "live" | "fixture";
}> => {
  const env = input.env ?? process.env;
  return Effect.gen(function* () {
    const blocks: ReviewBlock[] = [];
    const itemsResolved = yield* resolveWithFallbackEffect({
      source: readManagedDataSource(env),
      fixture: [...REVIEW_ITEMS],
      empty: [],
      env,
      isLiveUseful: (items) => items.length > 0,
      live: Effect.gen(function* () {
        const home = yield* resolveDashboardManagedHomeEffect({
          orgId: input.orgId,
          env,
        }).pipe(Effect.orDie);
        const execIds = yield* listPendingExecutionIdsEffect(home);
        const sourceIds = yield* listPendingSourceIdsEffect(home);
        const items: ReviewItem[] = [];

        for (const id of execIds) {
          const record = yield* Effect.tryPromise({
            try: () => loadPendingExecution(id, home),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          if (!record) continue;
          if (blocksSession(record)) {
            blocks.push({
              id: record.executionId,
              title: record.operationId,
              covers: sessionInWords(record) ?? "this session",
              blockedAt: record.block?.at ?? "",
              change: changeDetail(record, input.canApprove === true),
            });
            continue;
          }
          if (record.status === "pending") {
            items.push({
              id: record.executionId,
              kind: "change",
              kindLabel: "CHANGE",
              title: record.operationId,
              badge: `${record.risk.level} risk`,
              badgeTone:
                record.risk.policy === "block"
                  ? "danger"
                  : record.risk.policy === "mandate"
                    ? "warn"
                    : "neutral",
              listMeta: `Parked ${relativeTime(record.createdAt)}`,
              statusLine: expiresLine(record.expiresAt),
              statusTone:
                Date.parse(record.expiresAt) - Date.now() < 30 * 60_000 ? "danger" : "neutral",
              changeStatus: "pending",
              change: changeDetail(record, input.canApprove === true),
            });
            continue;
          }
          // Consumed but outcome not finalized — only alarm after grace (healthy runs finalize quickly).
          if (record.status === "outcome_unknown") {
            const consumedMs = record.consumedAt ? Date.parse(record.consumedAt) : NaN;
            const ageMs = Number.isFinite(consumedMs) ? Date.now() - consumedMs : 0;
            const needsAttention = ageMs >= OUTCOME_UNKNOWN_ATTENTION_MS;
            if (!needsAttention) continue;
            items.push({
              id: record.executionId,
              kind: "change",
              kindLabel: "CHANGE",
              title: record.operationId,
              badge: "OUTCOME UNKNOWN",
              badgeTone: "danger",
              listMeta: `Consumed ${record.consumedAt ? relativeTime(record.consumedAt) : "recently"}`,
              statusLine: record.idempotencyCapable
                ? "Outcome unknown — mark applied/not applied, or retry with idempotency key"
                : "Outcome unknown — mark applied or not applied (connector is not idempotency-capable)",
              statusTone: "danger",
              changeStatus: "outcome_unknown",
              idempotencyCapable: record.idempotencyCapable,
              idempotencyKey: mandateIdempotencyKey(record.executionId),
              needsOutcomeAttention: true,
              change: changeDetail(record, input.canApprove === true),
            });
          }
        }

        for (const id of sourceIds) {
          const record = yield* readPendingSourceEffect(id, home);
          if (!record || record.status !== "pending") continue;
          items.push({
            id: record.proposalId,
            kind: "source",
            kindLabel: "NEW SOURCE",
            title: `Add ${record.entry.name || record.entry.id}`,
            badge: "Proposed by an agent",
            badgeTone: "neutral",
            listMeta: `${record.proposedBy ?? "unknown"}, ${relativeTime(record.createdAt)}`,
            statusLine: expiresLine(record.expiresAt),
            statusTone: "neutral",
          });
        }

        const chatSessions = yield* listAgentChatSessionsEffect({
          orgId: input.orgId,
          env,
          includeArchived: true,
        }).pipe(Effect.catch(() => Effect.succeed([])));
        const privateThreadIds =
          chatSessions.length > 0
            ? yield* loadPrivateAgentChatThreadIdsEffect({ orgId: input.orgId ?? "", env })
            : new Set<string>();
        for (const session of chatSessions) {
          const pending = session.pendingPermission;
          if (!pending) continue;
          const usesPrivateNotes = sessionUsesPrivateNotes(session, privateThreadIds);
          const canOpenThread = canAccessAgentChatSession({
            session,
            actorUserId: input.actorUserId,
            isAdmin: input.isAdmin,
            usesPrivateNotes,
          });
          // Nobody may see or decide a thread permission they cannot open.
          if (!canOpenThread) {
            continue;
          }
          items.push({
            id: pending.id,
            kind: "permission",
            kindLabel: "PERMISSION",
            title: pending.prompt,
            badge: "Approval required",
            badgeTone: "warn",
            listMeta: session.parentSessionId
              ? `${session.title}, child of ${session.parentSessionId}, ${relativeTime(pending.createdAt)}`
              : `${session.title}, ${relativeTime(pending.createdAt)}`,
            statusLine: "Waiting on a person",
            statusTone: "warn",
            argumentDigest: pending.argumentDigest ?? null,
          });
        }

        return items;
      }),
    });

    let policies: ApprovalPolicyRow[] = [];
    if (itemsResolved.source === "fixture") {
      policies = [...APPROVAL_POLICIES];
    } else {
      // The gateway applies one rules file from its own home, for every org. Read that same file.
      // An empty list means the rules could not be read. The page says so.
      const config = yield* readOperationRiskConfigEffect(
        env.CLAWQL_HOME?.trim() || undefined
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      const enforced = yield* operationRiskEnforceEnabledEffect(env);
      if (config) {
        const sourceTtlHours = yield* pendingSourceTtlHoursEffect(env);
        policies = [
          ...overridePolicies(config.overrides ?? {}),
          ...defaultApprovalPolicies(sourceTtlHours),
        ];
        // With enforcement off nothing waits and nothing is blocked, so no row may say it does.
        // A proposed source has its own approval step, which this setting does not change.
        if (!enforced) {
          policies = policies.map((row) =>
            row.id === "pol_default_source" ? row : { ...row, ...policyColumns("allow") }
          );
        }
      }
    }

    return { items: itemsResolved.data, blocks, policies, source: itemsResolved.source };
  });
};

export type ManagedReviewError = {
  readonly _tag: "ManagedReviewError";
  readonly reason: string;
};

function asReviewError(cause: unknown): ManagedReviewError {
  return {
    _tag: "ManagedReviewError",
    reason: cause instanceof Error ? cause.message : String(cause),
  };
}

export type ReviewDecision =
  "approve" | "decline" | "decline_block" | "unblock" | OutcomeUnknownResolve;

const CHANGE_AUDIT_ACTIONS = {
  approve: "review.change_approve",
  decline: "review.change_decline",
  decline_block: "review.change_decline_block",
  unblock: "review.change_unblock",
  mark_applied: "review.change_mark_applied",
  mark_not_applied: "review.change_mark_not_applied",
  retry_with_key: "review.change_retry_with_key",
} as const satisfies Record<ReviewDecision, AuditActionName>;

export const decideManagedReviewEffect = (input: {
  readonly id: string;
  readonly kind: "change" | "source";
  readonly decision: ReviewDecision;
  readonly operatorId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly ok: true; readonly id: string; readonly status: string },
  ManagedReviewError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId?.trim() || "";
    if (!orgId) {
      return yield* Effect.fail({
        _tag: "ManagedReviewError" as const,
        reason: "orgId required",
      });
    }
    const home = yield* resolveDashboardManagedHomeEffect({
      orgId,
      env,
    }).pipe(Effect.mapError(asReviewError));

    const allowDecision = input.decision === "approve" || input.decision === "retry_with_key";
    const auditAction: AuditActionName =
      input.kind === "source"
        ? input.decision === "approve"
          ? "review.source_approve"
          : "review.source_decline"
        : CHANGE_AUDIT_ACTIONS[input.decision];
    const auditOutcome = `${input.id}:${input.decision}:by=${input.operatorId}`;
    // A change is recorded together with its decision, below, so that a refused one is not.
    const recordedWithDecision = input.kind === "change" && input.decision === "approve";
    if (allowDecision && !recordedWithDecision) {
      yield* Effect.tryPromise({
        try: () => auditRequired(orgId, input.operatorId, auditAction, auditOutcome, "ok", env),
        catch: asReviewError,
      });
    }

    if (input.kind === "change") {
      if (
        input.decision === "mark_applied" ||
        input.decision === "mark_not_applied" ||
        input.decision === "retry_with_key"
      ) {
        // Narrow before the Promise closure — TS does not carry the union guard into tryPromise.
        const resolution: OutcomeUnknownResolve = input.decision;
        const record = yield* Effect.tryPromise({
          try: () =>
            resolution === "retry_with_key"
              ? redriveOutcomeUnknownWithKey(input.id, undefined, home)
              : resolvePendingOutcomeUnknown(input.id, resolution, home),
          catch: asReviewError,
        });
        if (!allowDecision) {
          yield* Effect.promise(() =>
            auditOrKeep({
              orgId,
              actor: input.operatorId,
              action: auditAction,
              outcome: auditOutcome,
              tone: "warn",
              env,
            })
          );
        }
        return { ok: true as const, id: record.executionId, status: record.status };
      }
      const operator = { kind: "operator" as const, id: input.operatorId };
      if (input.decision === "unblock") {
        const record = yield* Effect.tryPromise({
          try: () =>
            liftPendingBlock(input.id, {
              home,
              liftedBy: operator,
              record: async () => {
                await auditRequired(orgId, input.operatorId, auditAction, auditOutcome, "ok", env);
              },
            }),
          catch: asReviewError,
        });
        return { ok: true as const, id: record.executionId, status: "unblocked" };
      }
      const decision = input.decision === "approve" ? "approve" : "decline";
      const entry = { orgId, actor: input.operatorId, action: auditAction, env };
      let approvalRecorded = false;
      const record = yield* Effect.tryPromise({
        try: async () => {
          try {
            return await decidePendingExecution(input.id, decision, {
              home,
              approvedBy: operator,
              blockSession: input.decision === "decline_block",
              record: async () => {
                if (decision === "decline") {
                  await auditOrKeep({ ...entry, outcome: auditOutcome, tone: "warn" });
                  return;
                }
                await auditRequired(orgId, input.operatorId, auditAction, auditOutcome, "ok", env);
                approvalRecorded = true;
              },
            });
          } catch (cause) {
            // The log is another database, so its entry stays when the approval cannot be saved.
            if (approvalRecorded) {
              await auditOrKeep({
                ...entry,
                outcome: `${input.id}:approve_not_saved:by=${input.operatorId}`,
                tone: "danger",
              });
            }
            throw cause;
          }
        },
        catch: asReviewError,
      });
      return { ok: true as const, id: record.executionId, status: record.status };
    }

    if (input.decision !== "approve" && input.decision !== "decline") {
      return yield* Effect.fail({
        _tag: "ManagedReviewError" as const,
        reason: "Source proposals only support approve or decline",
      });
    }
    const result = yield* approveSourceEffect({
      proposalId: input.id,
      decision: input.decision,
      approvedBy: { kind: "operator", id: input.operatorId },
      home,
      orgId,
      actor: input.operatorId,
    }).pipe(Effect.mapError(asReviewError));
    if (input.decision === "decline") {
      yield* Effect.promise(() =>
        auditOrKeep({
          orgId,
          actor: input.operatorId,
          action: auditAction,
          outcome: auditOutcome,
          tone: "warn",
          env,
        })
      );
    }
    return { ok: true as const, id: result.proposalId, status: result.status };
  });

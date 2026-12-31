/**
 * Agent Chat permission prompt and decide path.
 */
import { type AcpPermissionOutcome } from "clawql-agents";
import { Effect } from "effect";

import {
  isHighTierAgentChatPermission,
  resolveAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import { postRemoteRunnerControlEffect } from "@/lib/managed/live/agent-chat-runner-host";
import { enqueueHostedRunnerControlEffect } from "@/lib/managed/live/agent-chat-turn/hosted-runner-turn";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import { getRunnerRecordEffect } from "@/lib/managed/live/runners";
import {
  executeOpenAgentChatPullRequestEffect,
  parseOpenPullRequestArgs,
  verifyOpenPullRequestApproval,
} from "@/lib/managed/live/agent-chat-pr";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import type { GithubFetch } from "@/lib/managed/live/agent-chat-github-api";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  assertCanAccessAgentChatSessionEffect,
  surfaceChildApprovalOnParentEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { auditOrKeep, auditRequired } from "./save";

const DECIDE_CLAIM_STALE_MS = 30_000;

function permissionDecisionOutcome(input: {
  readonly permissionId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly actor: string;
  readonly argumentDigest: string | null;
  readonly parentId: string;
  readonly childId: string;
}): string {
  return input.parentId
    ? `${input.permissionId}:${input.decision}:digest=${input.argumentDigest ?? "none"}:by=${input.actor}; parent=${input.parentId}; child=${input.childId}`
    : `${input.permissionId}:${input.decision}:digest=${input.argumentDigest ?? "none"}:by=${input.actor}`;
}

export function permissionPrompt(params: Record<string, unknown> | undefined): string {
  if (!params) return "The coding agent asked for permission.";
  const tool = params.toolCall ?? params.tool ?? params.title ?? params.reason;
  if (typeof tool === "string" && tool.trim()) return tool.trim();
  if (tool && typeof tool === "object" && "title" in tool) {
    const title = (tool as { title?: unknown }).title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return "The coding agent asked for permission.";
}

export const decideAgentChatPermissionEffect = (input: {
  readonly permissionId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly argumentDigest?: string | null;
  readonly approvalProof?: { readonly method: "webauthn"; readonly response: unknown } | null;
  /** Set by the API route after WebAuthn / e2e proof verify (Track B3). */
  readonly approvalProofVerified?: boolean;
  readonly fetchImpl?: GithubFetch;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const listed = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    const current = listed.find((row) => row.pendingPermission?.id === input.permissionId);
    if (!current || !current.pendingPermission) {
      return yield* Effect.fail(new Error("No parked permission with that id"));
    }
    if (input.actorUserId !== undefined || input.isAdmin !== undefined) {
      yield* assertCanAccessAgentChatSessionEffect({
        session: current,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env,
      });
    }
    const pending = current.pendingPermission;

    if (current.runnerId) {
      const runner = yield* getRunnerRecordEffect({
        orgId: input.orgId,
        runnerId: current.runnerId,
        env,
      }).pipe(Effect.mapError((err) => new Error(err.message)));
      const actorUserId = input.actorUserId?.trim() || "";
      const threadOwner = current.createdByUserId?.trim() || "";
      if (
        !runner ||
        !actorUserId ||
        runner.ownerUserId !== actorUserId ||
        (threadOwner && threadOwner !== actorUserId)
      ) {
        return yield* Effect.fail(
          new RunnerControlError(403, "Only the owner can approve an action on this computer")
        );
      }
    }

    if (
      input.argumentDigest &&
      pending.argumentDigest &&
      input.argumentDigest !== pending.argumentDigest
    ) {
      return yield* Effect.fail(
        new Error(
          "Permission arguments changed since park (digest mismatch). Request stays parked."
        )
      );
    }

    const highTier = isHighTierAgentChatPermission({
      prompt: pending.prompt,
      argumentsJson: pending.argumentsJson,
    });
    if (input.decision === "allow-once" && highTier) {
      // Match isE2eApprovalProof: skip flag is never enough alone in production.
      const skipVerifyAllowed =
        env.NODE_ENV !== "production" &&
        env.CLAWQL_E2E_HARNESS === "1" &&
        env.CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY === "1";
      const verified =
        input.approvalProofVerified === true || (skipVerifyAllowed && Boolean(input.approvalProof));
      if (!verified) {
        return yield* Effect.fail(
          new Error("Passkey required for this high-tier Agent Chat approval.")
        );
      }
      if (!pending.argumentDigest) {
        return yield* Effect.fail(
          new Error("High-tier permission is missing an argument digest; refuse allow.")
        );
      }
    }

    const claimedAt = new Date().toISOString();
    yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.pendingPermission?.id === input.permissionId);
        if (!row || !row.pendingPermission) {
          throw new Error("No parked permission with that id");
        }
        if (row.pendingPermission.decision) {
          throw new Error("No parked permission with that id");
        }
        const existingClaim = row.pendingPermission.decidingAt
          ? Date.parse(row.pendingPermission.decidingAt)
          : NaN;
        if (Number.isFinite(existingClaim) && Date.now() - existingClaim < DECIDE_CLAIM_STALE_MS) {
          throw new Error("No parked permission with that id");
        }
        const next = {
          ...row,
          pendingPermission: {
            ...row.pendingPermission,
            decidingAt: claimedAt,
          },
          updatedAt: claimedAt,
        };
        return { sessions: replaceAgentChatSession(rows, next), result: next };
      },
    });

    const parentId = current.parentSessionId?.trim() || "";
    const auditOutcome = permissionDecisionOutcome({
      permissionId: input.permissionId,
      decision: input.decision,
      actor: input.actor,
      argumentDigest: pending.argumentDigest,
      parentId,
      childId: current.id,
    });

    const unclaim = mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.pendingPermission?.id === input.permissionId);
        if (!row || !row.pendingPermission || row.pendingPermission.decision) {
          return { sessions: rows, result: row ?? current };
        }
        const next = {
          ...row,
          pendingPermission: {
            ...row.pendingPermission,
            decidingAt: null,
          },
          updatedAt: new Date().toISOString(),
        };
        return { sessions: replaceAgentChatSession(rows, next), result: next };
      },
    });

    let wormEntryId: string | null = null;
    if (input.decision === "allow-once") {
      const audited = yield* Effect.tryPromise({
        try: () =>
          auditRequired(
            input.orgId,
            input.actor,
            "agent_chat.permission_decided",
            auditOutcome,
            "ok",
            env
          ),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.tapError(() => unclaim));
      wormEntryId = audited;
    }

    const openPrArgs = parseOpenPullRequestArgs(pending.argumentsJson);
    const runnerPrHosted = isHostedExecutionBlocked(env) && Boolean(current.runnerId);
    if (input.decision === "allow-once" && openPrArgs) {
      yield* Effect.try({
        try: () =>
          verifyOpenPullRequestApproval({
            approved: openPrArgs,
            approvedDigest: pending.argumentDigest,
            requireCommitPin: runnerPrHosted,
            requireNonEmptyFiles: runnerPrHosted,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.tapError(() => unclaim));
    }

    if (runnerPrHosted && openPrArgs) {
      const decidedAt = new Date().toISOString();
      if (input.decision === "reject-once") {
        void auditOrKeep({
          orgId: input.orgId,
          actor: input.actor,
          action: "agent_chat.permission_decided",
          outcome: auditOutcome,
          tone: "warn",
          env,
        });
        const decisionText =
          `A person (${input.actor}) rejected this action` +
          (pending.argumentDigest ? ` against ${pending.argumentDigest}.` : ".");
        return yield* mutateAgentChatJournalEffect({
          orgId: input.orgId,
          env,
          mutate: (rows) => {
            const row = rows.find((session) => session.id === current.id) ?? current;
            const next = appendAgentChatActivity(
              appendAgentChatMessage(
                {
                  ...row,
                  status: "idle" as const,
                  reason: row.reason ?? "A person rejected this permission.",
                  pendingPermission: null,
                  lastPermissionDecision: {
                    id: input.permissionId,
                    decision: "reject-once",
                    decidedBy: input.actor,
                    decidedAt,
                    argumentDigest: pending.argumentDigest,
                  },
                  updatedAt: decidedAt,
                },
                "system",
                decisionText
              ),
              "status",
              "Permission rejected",
              decisionText,
              {
                policyDecision: {
                  outcome: "blocked",
                  ruleId: AGENT_CHAT_RULE.permissionReject,
                },
                wormEntryId,
              }
            );
            return { sessions: replaceAgentChatSession(rows, next), result: next };
          },
        });
      }

      const executed = yield* executeOpenAgentChatPullRequestEffect({
        session: current,
        args: openPrArgs,
        approvedDigest: pending.argumentDigest,
        orgId: input.orgId,
        actor: input.actor,
        actorUserId: input.actorUserId,
        env,
        fetchImpl: input.fetchImpl,
        runnerTimeoutMs: input.runnerTimeoutMs,
        runnerPollIntervalMs: input.runnerPollIntervalMs,
      }).pipe(Effect.tapError(() => unclaim));

      return yield* mutateAgentChatJournalEffect({
        orgId: input.orgId,
        env,
        mutate: (rows) => {
          const row = rows.find((session) => session.id === executed.id) ?? executed;
          const next: AgentChatSession = {
            ...row,
            pendingPermission: null,
            lastPermissionDecision: {
              id: input.permissionId,
              decision: "allow-once",
              decidedBy: input.actor,
              decidedAt,
              argumentDigest: pending.argumentDigest,
            },
            updatedAt: decidedAt,
          };
          return { sessions: replaceAgentChatSession(rows, next), result: next };
        },
      });
    }

    if (isHostedExecutionBlocked(env) && current.runnerId) {
      yield* enqueueHostedRunnerControlEffect({
        orgId: input.orgId,
        session: current,
        env,
        event: {
          type: "permission.decide",
          permissionId: input.permissionId,
          outcome: input.decision,
          argumentDigest: pending.argumentDigest ?? null,
          highTierProof: null,
        },
      }).pipe(Effect.tapError(() => unclaim));
      const decidedAt = new Date().toISOString();
      return yield* mutateAgentChatJournalEffect({
        orgId: input.orgId,
        env,
        mutate: (rows) => {
          const row = rows.find((session) => session.pendingPermission?.id === input.permissionId);
          if (!row || !row.pendingPermission) {
            throw new Error("No parked permission with that id");
          }
          const next = {
            ...row,
            pendingPermission: {
              ...row.pendingPermission,
              decision: input.decision,
              decidedBy: input.actor,
              decidedAt,
              decidingAt: null,
              delivery: "sent" as const,
              wormEntryId: wormEntryId ?? row.pendingPermission.wormEntryId,
            },
            lastPermissionDecision: {
              id: input.permissionId,
              decision: input.decision,
              decidedBy: input.actor,
              decidedAt,
              argumentDigest: pending.argumentDigest,
            },
            updatedAt: decidedAt,
          };
          const noted = appendAgentChatActivity(
            next,
            "status",
            "Decision sent",
            "The decision was sent to your computer."
          );
          return { sessions: replaceAgentChatSession(rows, noted), result: noted };
        },
      }).pipe(
        Effect.tap((decided) =>
          surfaceChildApprovalOnParentEffect({
            orgId: input.orgId,
            child: decided,
            kind: "decided",
            permissionId: input.permissionId,
            decision: input.decision,
            wormEntryId,
            env,
          })
        ),
        Effect.tap(() => {
          if (input.decision !== "reject-once") return Effect.void;
          // The reject is already on its way. Do not wait on the audit log.
          void auditOrKeep({
            orgId: input.orgId,
            actor: input.actor,
            action: "agent_chat.permission_decided",
            outcome: auditOutcome,
            tone: "warn",
            env,
          });
          return Effect.void;
        })
      );
    }

    if (current.runnerKind === "remote") {
      yield* postRemoteRunnerControlEffect({
        sessionId: current.id,
        orgId: input.orgId,
        event: {
          type: "permission.decide",
          permissionId: input.permissionId,
          outcome: input.decision,
          argumentDigest: pending.argumentDigest ?? null,
          highTierProof: null,
        },
        env,
      }).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            yield* unclaim;
            if (input.decision === "allow-once") {
              yield* Effect.promise(() =>
                auditOrKeep({
                  orgId: input.orgId,
                  actor: input.actor,
                  action: "agent_chat.permission_not_delivered",
                  outcome: `${auditOutcome}:not_delivered`,
                  tone: "danger",
                  env,
                })
              );
            }
          })
        )
      );
    }

    const decidedAt = new Date().toISOString();
    const withDecision = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.pendingPermission?.id === input.permissionId);
        if (!row || !row.pendingPermission) {
          throw new Error("No parked permission with that id");
        }
        if (row.pendingPermission.decision) {
          throw new Error("No parked permission with that id");
        }
        const next = {
          ...row,
          pendingPermission: {
            ...row.pendingPermission,
            decision: input.decision,
            decidedBy: input.actor,
            decidedAt,
            decidingAt: null,
            wormEntryId: wormEntryId ?? row.pendingPermission.wormEntryId,
          },
          updatedAt: decidedAt,
        };
        return { sessions: replaceAgentChatSession(rows, next), result: next };
      },
    });

    const outcome: AcpPermissionOutcome = {
      outcome: "selected",
      optionId: input.decision,
    };
    const resumed = resolveAgentPermission(input.permissionId, outcome);

    const decisionText =
      input.decision === "allow-once"
        ? `A person (${input.actor}) allowed this action once` +
          (pending.argumentDigest ? ` against ${pending.argumentDigest}.` : ".")
        : `A person (${input.actor}) rejected this action` +
          (pending.argumentDigest ? ` against ${pending.argumentDigest}.` : ".");

    const nextStatus = resumed
      ? ("working" as const)
      : input.decision === "allow-once"
        ? ("idle" as const)
        : current.codingAgent
          ? ("idle" as const)
          : ("blocked" as const);

    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.id === withDecision.id) ?? withDecision;
        const withMessage = appendAgentChatMessage(
          {
            ...row,
            status: nextStatus,
            reason:
              input.decision === "reject-once"
                ? (row.reason ?? "A person rejected this permission.")
                : resumed
                  ? null
                  : (row.reason ??
                    "Decision recorded. The coding agent is no longer waiting on this process."),
            pendingPermission: null,
            lastPermissionDecision: {
              id: input.permissionId,
              decision: input.decision,
              decidedBy: input.actor,
              decidedAt,
              argumentDigest: pending.argumentDigest,
            },
            updatedAt: new Date().toISOString(),
          },
          "system",
          decisionText
        );
        const decided = appendAgentChatActivity(
          withMessage,
          "status",
          input.decision === "allow-once" ? "Permission allowed" : "Permission rejected",
          decisionText,
          {
            policyDecision: {
              outcome: input.decision === "allow-once" ? "allowed" : "blocked",
              ruleId:
                input.decision === "allow-once"
                  ? AGENT_CHAT_RULE.permissionAllow
                  : AGENT_CHAT_RULE.permissionReject,
            },
            wormEntryId,
          }
        );
        return {
          sessions: replaceAgentChatSession(rows, decided),
          result: decided,
        };
      },
    }).pipe(
      Effect.flatMap((decided) => {
        if (!decided.parentSessionId) return Effect.succeed(decided);
        return surfaceChildApprovalOnParentEffect({
          orgId: input.orgId,
          child: decided,
          kind: "decided",
          permissionId: input.permissionId,
          decision: input.decision,
          wormEntryId,
          env,
        }).pipe(Effect.map(() => decided));
      }),
      Effect.flatMap((decided) => {
        if (input.decision !== "allow-once") return Effect.succeed(decided);
        const openPrArgs = parseOpenPullRequestArgs(pending.argumentsJson);
        if (!openPrArgs) return Effect.succeed(decided);
        return executeOpenAgentChatPullRequestEffect({
          session: decided,
          args: openPrArgs,
          approvedDigest: pending.argumentDigest,
          orgId: input.orgId,
          actor: input.actor,
          actorUserId: input.actorUserId,
          env,
          fetchImpl: input.fetchImpl,
        });
      }),
      Effect.tap(() => {
        if (input.decision !== "reject-once") return Effect.void;
        // Act first: the reject is already applied. Do not wait on the audit log.
        void auditOrKeep({
          orgId: input.orgId,
          actor: input.actor,
          action: "agent_chat.permission_decided",
          outcome: auditOutcome,
          tone: "warn",
          env,
        });
        return Effect.void;
      })
    );
  });

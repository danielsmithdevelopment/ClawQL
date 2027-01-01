/**
 * T34 Steps 3 & 4 — Live-backed First-Run Onboarding Checklist (Admin & Member).
 *
 * Every checklist item derives its `done` state exclusively from real live org
 * stores (model keys, paired computers, T24 document data policy, documents +
 * Agent Chat threads, tool connections, team roster/invites). Never synthetic.
 *
 * Per-user dismissal is persisted in `orgs/<orgId>/Dashboard/onboarding-dismissed.json`.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { sessionIsAdmin } from "@/lib/api-auth";
import { listCloudModelProvidersEffect } from "@/lib/managed/live/agent-chat-cloud-model";
import { filterAgentChatSessionsForActorEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";
import { listConnectionAccountsEffect } from "@/lib/managed/live/connection-accounts";
import { listManagedConnectionsEffect } from "@/lib/managed/live/connections";
import { loadManagedDocumentDataPolicyBundleEffect } from "@/lib/managed/live/data-policy";
import { listManagedDocumentsEffect } from "@/lib/managed/live/documents";
import { listRunnersEffect } from "@/lib/managed/live/runners";
import { listManagedTeamEffect } from "@/lib/managed/live/team";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type OnboardingChecklistItemId =
  | "model_or_computer"
  | "document_policy"
  | "upload_and_ask"
  | "connect_tool"
  | "invite_team"
  | "start_chat"
  | "connect_computer";

export type OnboardingChecklistItem = {
  readonly id: OnboardingChecklistItemId;
  readonly label: string;
  readonly detail: string;
  readonly done: boolean;
  readonly optional?: boolean;
  readonly href: string;
  readonly actionLabel: string;
  readonly secondaryHref?: string;
  readonly secondaryActionLabel?: string;
};

export type OnboardingChecklistState = {
  readonly roleKind: "admin" | "member";
  readonly dismissed: boolean;
  readonly completedCount: number;
  readonly totalCount: number;
  readonly allDone: boolean;
  /** True when the org already has a working cloud model key so members can chat at once. */
  readonly canChatImmediately: boolean;
  readonly items: readonly OnboardingChecklistItem[];
  readonly source: "live";
};

type DismissedStore = {
  version: 1;
  dismissedByUserId: Record<string, string>;
};

const MODEL_PROVIDER_IDS = new Set(["anthropic", "openai", "google", "xai"]);

const resolveDismissedPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "onboarding-dismissed.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

const loadDismissedStoreEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DismissedStore> =>
  Effect.gen(function* () {
    const path = yield* resolveDismissedPathEffect(input).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
    if (!path) return { version: 1, dismissedByUserId: {} };
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (
      !parsed ||
      typeof parsed.dismissedByUserId !== "object" ||
      parsed.dismissedByUserId === null ||
      Array.isArray(parsed.dismissedByUserId)
    ) {
      return { version: 1, dismissedByUserId: {} };
    }
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.dismissedByUserId as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) clean[k] = v;
    }
    return { version: 1, dismissedByUserId: clean };
  });

export const setManagedOnboardingDismissedEffect = (input: {
  readonly session: ManagedSession;
  readonly dismissed: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly dismissed: boolean }, Error> =>
  Effect.gen(function* () {
    const orgId = input.session.orgId.trim();
    const userId = input.session.userId.trim();
    if (!orgId || !userId) {
      return yield* Effect.fail(new Error("org and user required"));
    }
    const env = input.env ?? process.env;
    const path = yield* resolveDismissedPathEffect({ orgId, env });
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existingRaw =
              current &&
              typeof current.dismissedByUserId === "object" &&
              current.dismissedByUserId !== null &&
              !Array.isArray(current.dismissedByUserId)
                ? (current.dismissedByUserId as Record<string, unknown>)
                : {};
            const nextMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(existingRaw)) {
              if (typeof v === "string" && v.trim()) nextMap[k] = v;
            }
            if (input.dismissed) {
              nextMap[userId] = new Date().toISOString();
            } else {
              delete nextMap[userId];
            }
            return { version: 1, dismissedByUserId: nextMap };
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { dismissed: input.dismissed };
  });

export const loadManagedOnboardingChecklistEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OnboardingChecklistState> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId.trim();
    const userId = input.session.userId.trim();
    const isAdmin = sessionIsAdmin(input.session);
    const roleKind: "admin" | "member" = isAdmin ? "admin" : "member";

    if (!orgId) {
      return {
        roleKind,
        dismissed: false,
        completedCount: 0,
        totalCount: 0,
        allDone: false,
        canChatImmediately: false,
        items: [],
        source: "live",
      };
    }

    const liveEnv: NodeJS.ProcessEnv = {
      ...env,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };

    const [
      dismissedStore,
      cloudProviders,
      runners,
      dataPolicyBundle,
      documentsResult,
      allChatSessions,
      connectionAccounts,
      connectionsBundle,
      teamBundle,
    ] = yield* Effect.all([
      loadDismissedStoreEffect({ orgId, env: liveEnv }),
      listCloudModelProvidersEffect(liveEnv, orgId).pipe(Effect.catch(() => Effect.succeed([]))),
      listRunnersEffect({ orgId, env: liveEnv }).pipe(Effect.catch(() => Effect.succeed([]))),
      loadManagedDocumentDataPolicyBundleEffect({ orgId, env: liveEnv }).pipe(
        Effect.catch(() =>
          Effect.succeed({
            policy: {
              version: 1 as const,
              documents: "not_chosen" as const,
              allowedProviders: [],
              changedBy: "",
              changedAt: "",
            },
            needsAdminChoice: true,
            policyLoadFailed: true,
          })
        )
      ),
      listManagedDocumentsEffect({
        orgId,
        requesterUserId: userId,
        limit: 1,
        env: liveEnv,
      }).pipe(Effect.catch(() => Effect.succeed({ documents: [], total: 0, offset: 0, limit: 1 }))),
      listAgentChatSessionsEffect({ orgId, env: liveEnv }).pipe(
        Effect.catch(() => Effect.succeed([]))
      ),
      listConnectionAccountsEffect({ orgId, env: liveEnv }).pipe(
        Effect.catch(() => Effect.succeed([]))
      ),
      listManagedConnectionsEffect({ orgId, env: liveEnv }).pipe(
        Effect.catch(() => Effect.succeed({ connections: [], source: "live" as const }))
      ),
      isAdmin
        ? listManagedTeamEffect({ orgId, env: liveEnv }).pipe(
            Effect.catchCause(() =>
              Effect.succeed({
                people: [],
                groups: [],
                roles: [],
                approvers: [],
                source: "live" as const,
              })
            )
          )
        : Effect.succeed({
            people: [],
            groups: [],
            roles: [],
            approvers: [],
            source: "live" as const,
          }),
    ]);

    const visibleSessions = yield* filterAgentChatSessionsForActorEffect({
      sessions: allChatSessions,
      orgId,
      actorUserId: userId,
      isAdmin,
      env: liveEnv,
    }).pipe(Effect.catch(() => Effect.succeed([])));

    const dismissed = Boolean(userId && dismissedStore.dismissedByUserId[userId]);
    const hasOrgModelKey = cloudProviders.some((p) => p.available);
    const activeRunners = runners.filter((r) => !r.revokedAt);
    const hasAnyConnectedComputer = activeRunners.length > 0;
    const hasOwnConnectedComputer = activeRunners.some((r) => r.ownerUserId === userId);
    const hasDocumentPolicy =
      !dataPolicyBundle.needsAdminChoice &&
      !dataPolicyBundle.policyLoadFailed &&
      dataPolicyBundle.policy.documents !== "not_chosen";
    const hasDocument = documentsResult.total > 0;
    const hasAskedQuestion = visibleSessions.some((s) =>
      s.messages.some((m) => m.role === "operator")
    );
    const hasToolConnection =
      connectionAccounts.some((a) => !MODEL_PROVIDER_IDS.has(a.providerId.trim().toLowerCase())) ||
      connectionsBundle.connections.some(
        (c) =>
          !MODEL_PROVIDER_IDS.has(c.id.trim().toLowerCase()) &&
          (c.accounts.length > 0 || c.status === "connected")
      );
    const hasInvitedTeam =
      teamBundle.people.length > 1 || teamBundle.people.some((p) => p.invitePending === true);

    if (roleKind === "admin") {
      const uploadAndAskDone = hasDocument && hasAskedQuestion;
      const uploadAndAskDetail = uploadAndAskDone
        ? "Document uploaded and first question asked."
        : hasDocument
          ? "Document uploaded — ask a question about it in Agent Chat."
          : hasAskedQuestion
            ? "First question asked — upload a document so answers can cite it."
            : "Upload a PDF or document, then ask a question in Agent Chat.";

      const items: OnboardingChecklistItem[] = [
        {
          id: "model_or_computer",
          label: "Add a model key or connect a computer",
          detail: hasOrgModelKey
            ? "An organization model key is active for Agent Chat."
            : hasAnyConnectedComputer
              ? "A computer is connected to this organization."
              : "Add an Anthropic, OpenAI, Google, or xAI key so your team can chat right away, or connect a computer.",
          done: hasOrgModelKey || hasAnyConnectedComputer,
          href: "/connections",
          actionLabel: "Add model key",
          secondaryHref: "/agent-chat/setup",
          secondaryActionLabel: "Connect a computer",
        },
        {
          id: "document_policy",
          label: "Choose where documents may go",
          detail: hasDocumentPolicy
            ? dataPolicyBundle.policy.documents === "local_only"
              ? "Document policy set to local-only computers."
              : "Document policy set to approved cloud model providers."
            : "Decide whether documents stay local-only or may be read by selected cloud model providers.",
          done: hasDocumentPolicy,
          href: "/settings?section=privacy",
          actionLabel: "Set document policy",
        },
        {
          id: "upload_and_ask",
          label: "Upload a document and ask a question",
          detail: uploadAndAskDetail,
          done: uploadAndAskDone,
          href: hasDocument ? "/agent-chat" : "/documents",
          actionLabel: hasDocument ? "Ask in Agent Chat" : "Upload document",
        },
        {
          id: "connect_tool",
          label: "Connect a tool",
          detail: hasToolConnection
            ? "At least one external tool connection is active."
            : "Connect GitHub, Slack, Linear, or another tool for agents to search and run.",
          done: hasToolConnection,
          href: "/connections",
          actionLabel: "Connect a tool",
        },
        {
          id: "invite_team",
          label: "Invite the team",
          detail: hasInvitedTeam
            ? "Teammates have been invited to this organization."
            : "Invite colleagues by email. Once a model key is added, new members can chat immediately.",
          done: hasInvitedTeam,
          href: "/team",
          actionLabel: "Invite people",
        },
      ];

      const completedCount = items.filter((item) => item.done).length;
      return {
        roleKind,
        dismissed,
        completedCount,
        totalCount: items.length,
        allDone: completedCount === items.length,
        canChatImmediately: hasOrgModelKey,
        items,
        source: "live",
      };
    }

    // Shorter checklist for new members — they can chat immediately when the org has a model key.
    const memberItems: OnboardingChecklistItem[] = [
      {
        id: "start_chat",
        label: "Start your first chat",
        detail: hasAskedQuestion
          ? "You have started a thread in Agent Chat."
          : hasOrgModelKey
            ? "Your organization already has a model key — you can chat right now with no setup."
            : "Ask an administrator to add a model key, or connect your own computer.",
        done: hasAskedQuestion,
        href: "/agent-chat",
        actionLabel: "Open Agent Chat",
      },
      {
        id: "upload_and_ask",
        label: "Upload a document and ask a question",
        detail:
          hasDocument && hasAskedQuestion
            ? "Document uploaded and question asked."
            : hasDocument
              ? "Document ready — ask a question about it in Agent Chat."
              : "Upload a PDF or file to get cited answers in Agent Chat.",
        done: hasDocument && hasAskedQuestion,
        href: hasDocument ? "/agent-chat" : "/documents",
        actionLabel: hasDocument ? "Ask in Agent Chat" : "Upload document",
      },
      {
        id: "connect_computer",
        label: "Connect your computer",
        detail: hasOwnConnectedComputer
          ? "Your computer is connected."
          : "Optional: pair your computer to run coding agents on local projects.",
        done: hasOwnConnectedComputer,
        optional: true,
        href: "/agent-chat/setup",
        actionLabel: "Connect a computer",
      },
    ];

    const requiredMemberItems = memberItems.filter((item) => !item.optional);
    const completedCount = memberItems.filter((item) => item.done).length;
    return {
      roleKind,
      dismissed,
      completedCount,
      totalCount: memberItems.length,
      allDone: requiredMemberItems.every((item) => item.done),
      canChatImmediately: hasOrgModelKey,
      items: memberItems,
      source: "live",
    };
  });

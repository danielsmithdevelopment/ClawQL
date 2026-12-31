/**
 * Isolated replica worker process for two-server Postgres integration tests (T31).
 *
 * Each worker runs in its own Node process with its own `CLAWQL_HOME` disk
 * directory, its own Postgres pool, and its own module-level Maps/Sets.
 */
import type { ConsoleToRunnerEnvelope } from "clawql-agents";
import { createIssuedApiKeyStore } from "clawql-auth";
import {
  jsonObjectFileReadCountForTests,
  listPostgresJsonObjectsByPathsCallCountForTests,
  listPostgresJsonObjectsByPathsRowCountForTests,
  listPostgresJsonObjectsByPrefixCallCountForTests,
  listPostgresJsonStatePathsCallCountForTests,
  resetJsonObjectFileReadCountForTests,
  resetListPostgresJsonObjectsByPathsStatsForTests,
  resetListPostgresJsonObjectsByPrefixCallCountForTests,
  resetListPostgresJsonStatePathsCallCountForTests,
  resetStatePostgresPoolForTests,
  resolveStateNamespace,
} from "clawql-core";
import {
  decideDocumentRelease,
  type DocumentDataPolicy,
  type DocumentReleaseDestination,
} from "clawql-core/data-policy";
import {
  agentChatThreadUsedPrivateNoteEffect,
  markAgentChatThreadUsedPrivateNoteEffect,
} from "clawql-memory/visibility/private-thread";
import {
  addOrgMemberEffect,
  appendCreditEntry,
  createOrg,
  createTeamInviteEffect,
  getCreditAccount,
  getOrg,
  transferCredits,
} from "clawql-payments";
import { Effect } from "effect";

import {
  createAgentChatGuestLinkEffect,
  listAgentChatGuestLinksEffect,
  readAgentChatGuestViewEffect,
  revokeAgentChatGuestLinkEffect,
} from "@/lib/managed/live/agent-chat-guest-links";
import {
  deleteExpiredControlResultsEffect,
  rememberRunnerControlResultEffect,
  sweepExpiredControlResultsEffect,
  takeRunnerControlResultEffect,
} from "@/lib/managed/live/agent-chat-runner-control-store";
import {
  clearPreviewFrameEffect,
  purgeExpiredPreviewFramesEffect,
  readPreviewFrameEffect,
  rememberPreviewFrameEffect,
} from "@/lib/managed/live/agent-chat-preview-ephemeral";
import {
  failNextHostedTerminalDeleteForTests,
  readHostedTerminalChunksAfterEffect,
} from "@/lib/managed/live/agent-chat-terminal-store";
import {
  deleteAgentChatSessionEffect,
  failNextDeleteSessionJournalSaveForTests,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import {
  appendManagedAuditChainEntryEffect,
  loadManagedAuditChainRecordsEffect,
  verifyManagedAuditChainEffect,
  type ManagedAuditChainEntryPayload,
} from "@/lib/managed/live/audit-chain";
import {
  addOrRotateConnectionAccountEffect,
  listConnectionAccountsEffect,
  listEnabledConnectionProvidersEffect,
  removeConnectionAccountEffect,
} from "@/lib/managed/live/connection-accounts";
import {
  loadManagedDocumentDataPolicyBundleEffect,
  loadManagedDocumentDataPolicyEffect,
  saveManagedDocumentDataPolicyEffect,
} from "@/lib/managed/live/data-policy";
import {
  invalidateOrgConnectionSecretsCache,
  resolveOrgConnectionProviderEnvAsync,
} from "../../../src/provider-vault/org-connection-secrets";
import {
  issueManagedKeyEffect,
  listManagedKeysEffect,
  revokeManagedKeyEffect,
} from "@/lib/managed/live/keys";
import {
  acknowledgeAndListRunnerCommandsEffect,
  applyRunnerEventsEffect,
  bindAgentChatSessionToRunnerEffect,
  enqueueRunnerCommandEffect,
  sweepExpiredRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import { readAgentChatPartialEffect } from "@/lib/managed/live/runner-channel-partials";
import {
  authenticateRunnerTokenEffect,
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  listRunnersEffect,
  revokeRunnerEffect,
} from "@/lib/managed/live/runners";
import { listManagedTeamEffect } from "@/lib/managed/live/team";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";
import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

export type TwoServerWorkerCall =
  | { readonly op: "ping" }
  | {
      readonly op: "createChatSession";
      readonly orgId: string;
      readonly sessionId?: string;
      readonly title: string;
      readonly createdByUserId: string;
      readonly initialText?: string;
      readonly sensitiveArgsJson?: string;
      readonly sensitiveCommandOutput?: string;
    }
  | { readonly op: "getChatSession"; readonly orgId: string; readonly sessionId: string }
  | { readonly op: "listChatSessions"; readonly orgId: string }
  | {
      readonly op: "appendChatMessage";
      readonly orgId: string;
      readonly sessionId: string;
      readonly role: "user" | "assistant";
      readonly text: string;
    }
  | {
      readonly op: "provisionOrg";
      readonly orgId: string;
      readonly adminUserId: string;
      readonly adminEmail: string;
      readonly memberUserId: string;
      readonly memberEmail: string;
      readonly stripeCheckoutSessionId?: string;
    }
  | { readonly op: "getOrg"; readonly orgId: string }
  | {
      readonly op: "createTeamInvite";
      readonly orgId: string;
      readonly actorTenantId: string;
      readonly email: string;
      readonly orgRole?: "member" | "manager" | "billing_admin";
    }
  | { readonly op: "listTeam"; readonly orgId: string; readonly actorTenantId: string }
  | {
      readonly op: "fundOrgPool";
      readonly orgId: string;
      readonly amountCents: number;
      readonly idempotencyKey: string;
    }
  | {
      readonly op: "allocateCredits";
      readonly orgId: string;
      readonly toMemberTenantId: string;
      readonly amountCents: number;
      readonly actorTenantId: string;
      readonly idempotencyKey: string;
    }
  | { readonly op: "getCreditBalance"; readonly tenantId: string }
  | {
      readonly op: "issueApiKey";
      readonly orgId: string;
      readonly subjectId: string;
      readonly name: string;
      readonly scope?: string[];
    }
  | { readonly op: "listApiKeys"; readonly orgId: string }
  | { readonly op: "validateApiKey"; readonly orgId: string; readonly secret: string }
  | { readonly op: "revokeApiKey"; readonly orgId: string; readonly keyId: string }
  | { readonly op: "issuePairingCode"; readonly orgId: string; readonly ownerUserId: string }
  | {
      readonly op: "consumePairingCode";
      readonly code: string;
      readonly label: string;
      readonly platform: "darwin" | "linux";
      readonly runnerVersion: string;
    }
  | { readonly op: "authenticateRunner"; readonly token: string; readonly touch: boolean }
  | { readonly op: "listRunners"; readonly orgId: string }
  | {
      readonly op: "revokeRunner";
      readonly orgId: string;
      readonly runnerId: string;
      readonly actorUserId: string;
      readonly actorIsAdmin: boolean;
    }
  | {
      readonly op: "bindSessionToRunner";
      readonly orgId: string;
      readonly sessionId: string;
      readonly runnerId: string;
    }
  | {
      readonly op: "enqueueRunnerCommand";
      readonly orgId: string;
      readonly runnerId: string;
      readonly envelope: ConsoleToRunnerEnvelope;
    }
  | {
      readonly op: "ackAndListRunnerCommands";
      readonly orgId: string;
      readonly runnerId: string;
      readonly ack: number | null;
    }
  | {
      readonly op: "applyRunnerEvents";
      readonly token: string;
      readonly envelopes: readonly unknown[];
    }
  | { readonly op: "readPartial"; readonly orgId: string; readonly sessionId: string }
  | { readonly op: "loadDataPolicy"; readonly orgId: string }
  | { readonly op: "loadDataPolicyBundle"; readonly orgId: string }
  | {
      readonly op: "saveDataPolicy";
      readonly orgId: string;
      readonly userId: string;
      readonly documents: DocumentDataPolicy["documents"];
      readonly allowedProviders: readonly string[];
    }
  | {
      readonly op: "decideDocumentRelease";
      readonly orgId: string;
      readonly labels: readonly string[];
      readonly isDocument: boolean;
      readonly destination: DocumentReleaseDestination;
    }
  | { readonly op: "markPrivateThread"; readonly orgId: string; readonly sessionId: string }
  | { readonly op: "isPrivateThread"; readonly orgId: string; readonly sessionId: string }
  | {
      readonly op: "createGuestLink";
      readonly orgId: string;
      readonly sessionId: string;
      readonly actorUserId: string;
      readonly actor: string;
    }
  | { readonly op: "readGuestView"; readonly orgId: string; readonly token: string }
  | {
      readonly op: "revokeGuestLink";
      readonly orgId: string;
      readonly sessionId: string;
      readonly linkId: string;
      readonly actorUserId: string;
      readonly actor: string;
    }
  | { readonly op: "listGuestLinks"; readonly orgId: string; readonly sessionId: string }
  | {
      readonly op: "rememberControlResult";
      readonly orgId: string;
      readonly requestId: string;
      readonly runnerId: string;
      readonly sessionId: string;
      readonly ok: boolean;
      readonly error: string | null;
      readonly payloadJson: string | null;
      readonly nowIso?: string;
    }
  | {
      readonly op: "takeControlResult";
      readonly orgId: string;
      readonly runnerId: string;
      readonly requestId: string;
      readonly nowIso?: string;
    }
  | {
      readonly op: "deleteExpiredControlResults";
      readonly orgId: string;
      readonly nowIso?: string;
    }
  | {
      readonly op: "sweepExpiredRunnerCommands";
      readonly orgId?: string;
      readonly nowIso?: string;
    }
  | {
      readonly op: "readTerminalChunksAfter";
      readonly orgId: string;
      readonly sessionId: string;
      readonly afterSeq?: number;
    }
  | {
      readonly op: "deleteChatSession";
      readonly orgId: string;
      readonly sessionId: string;
      readonly actorUserId: string;
      readonly isAdmin?: boolean;
      readonly hostedMode?: boolean;
    }
  | {
      readonly op: "failNextTerminalDelete";
      readonly count?: number;
    }
  | {
      readonly op: "failNextDeleteSessionJournalSave";
      readonly count?: number;
    }
  | {
      readonly op: "sweepExpiredControlResults";
      readonly orgId?: string;
      readonly nowIso?: string;
    }
  | {
      readonly op: "appendAuditChainEntry";
      readonly entry: ManagedAuditChainEntryPayload;
      readonly retry?: boolean;
    }
  | { readonly op: "loadAuditChainRecords"; readonly orgId: string }
  | { readonly op: "verifyAuditChain"; readonly orgId: string }
  | { readonly op: "listManagedAudit"; readonly orgId: string }
  | {
      readonly op: "addOrRotateConnectionAccount";
      readonly orgId: string;
      readonly userId: string;
      readonly providerId: string;
      readonly secret: string;
      readonly accountId?: string;
    }
  | {
      readonly op: "removeConnectionAccount";
      readonly orgId: string;
      readonly userId: string;
      readonly accountId: string;
    }
  | { readonly op: "listConnectionAccounts"; readonly orgId: string }
  | { readonly op: "listEnabledConnectionProviders"; readonly orgId: string }
  | {
      readonly op: "resolveConnectionProviderEnv";
      readonly orgId: string;
      readonly ttlMs?: number;
    }
  | { readonly op: "reset" }
  | {
      readonly op: "rememberPreviewFrame";
      readonly orgId: string;
      readonly sessionId: string;
      readonly runnerId: string;
      readonly ownerUserId: string;
      readonly previewId: string;
      readonly frameSeq: number;
      readonly dataBase64: string;
      readonly sha256: string;
      readonly width: number;
      readonly height: number;
      readonly url: string | null;
      readonly title: string | null;
      readonly nowMs?: number;
      readonly ttlMs?: number;
    }
  | {
      readonly op: "readPreviewFrame";
      readonly orgId: string;
      readonly sessionId: string;
      readonly actorUserId: string;
      readonly runnerId?: string;
      readonly nowMs?: number;
    }
  | {
      readonly op: "clearPreviewFrame";
      readonly orgId: string;
      readonly sessionId: string;
    }
  | {
      readonly op: "purgeExpiredPreviewFrames";
      readonly orgId: string;
      readonly nowMs?: number;
    }
  | {
      /** One HTTP request, answered by this server's real Next route handler. */
      readonly op: "route";
      readonly method: "GET" | "POST";
      readonly path: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
    }
  | { readonly op: "shutdown" };

export type WorkerRpcRequest = {
  readonly id: number;
  readonly call: TwoServerWorkerCall;
};

export type WorkerRpcResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string; readonly status?: number };

const ROUTES: Readonly<
  Record<
    string,
    () => Promise<Partial<Record<"GET" | "POST", (req: Request) => Response | Promise<Response>>>>
  >
> = {
  "/api/managed/agent-chat": () => import("@/app/api/managed/agent-chat/route"),
  "/api/runner/v1/hello": () => import("@/app/api/runner/v1/hello/route"),
  "/api/runner/v1/commands": () => import("@/app/api/runner/v1/commands/route"),
  "/api/runner/v1/events": () => import("@/app/api/runner/v1/events/route"),
};

async function handleCall(call: TwoServerWorkerCall): Promise<unknown> {
  const env = process.env;
  switch (call.op) {
    case "ping":
      return {
        pid: process.pid,
        home: env.CLAWQL_HOME ?? "",
        homeKey: resolveStateNamespace(env),
      };

    case "route": {
      const url = new URL(call.path, "http://127.0.0.1:3040");
      const handler = (await ROUTES[url.pathname]?.())?.[call.method];
      if (!handler) throw new Error(`no route for ${call.method} ${url.pathname}`);
      const response = await handler(
        new Request(url, { method: call.method, headers: call.headers, body: call.body })
      );
      return { status: response.status, body: await response.text() };
    }

    case "createChatSession": {
      let created: AgentChatSession = createAgentChatSession({
        title: call.title,
        codingAgent: "Cursor",
        providerId: "anthropic",
        providerLabel: "Anthropic",
        modelId: "claude-sonnet-4-5",
        createdByUserId: call.createdByUserId,
      });
      if (call.sessionId) {
        created = { ...created, id: call.sessionId };
      }
      if (call.initialText) {
        created = appendAgentChatMessage(created, "user", call.initialText);
      }
      if (call.sensitiveArgsJson) {
        created = {
          ...created,
          pendingPermission: {
            id: "perm_two_server",
            prompt: "Run command",
            createdAt: new Date().toISOString(),
            argumentsJson: call.sensitiveArgsJson,
          },
        };
      }
      if (call.sensitiveCommandOutput) {
        created = {
          ...created,
          lastCommandResult: {
            kind: "shell",
            command: "echo secret",
            exitCode: 0,
            signal: null,
            output: call.sensitiveCommandOutput,
            passed: true,
            at: new Date().toISOString(),
          },
        };
      }
      return Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: call.orgId,
          env,
          mutate: (sessions) => ({
            sessions: [...sessions, created],
            result: created,
          }),
        })
      );
    }

    case "getChatSession":
      return Effect.runPromise(
        getAgentChatSessionEffect({ id: call.sessionId, orgId: call.orgId, env })
      );

    case "listChatSessions":
      return Effect.runPromise(listAgentChatSessionsEffect({ orgId: call.orgId, env }));

    case "appendChatMessage": {
      const current = await Effect.runPromise(
        getAgentChatSessionEffect({ id: call.sessionId, orgId: call.orgId, env })
      );
      if (!current) throw new Error(`Session not found: ${call.sessionId}`);
      const next = appendAgentChatMessage(current, call.role, call.text);
      return saveSession(call.orgId, env, next);
    }

    case "provisionOrg": {
      const createdOrg = await createOrg(
        {
          orgId: call.orgId,
          billingAdminTenantId: call.adminUserId,
          billingAdminEmail: call.adminEmail,
          planId: "internal",
          stripeCheckoutSessionId: call.stripeCheckoutSessionId,
        },
        env
      );
      await Effect.runPromise(
        addOrgMemberEffect(
          {
            orgId: call.orgId,
            actorTenantId: call.adminUserId,
            memberTenantId: call.memberUserId,
            email: call.memberEmail,
            allocationRoleId: "employee",
            orgRole: "member",
            bypassSeatCheck: true,
          },
          env
        )
      );
      return { ok: true, poolTenantId: createdOrg.poolTenantId };
    }

    case "getOrg":
      return getOrg(call.orgId, env);

    case "createTeamInvite": {
      const created = await Effect.runPromise(
        createTeamInviteEffect(
          {
            orgId: call.orgId,
            actorTenantId: call.actorTenantId,
            email: call.email,
            orgRole: call.orgRole ?? "member",
          },
          env
        )
      );
      return { inviteId: created.invite.id, email: created.invite.email };
    }

    case "listTeam":
      return Effect.runPromise(
        listManagedTeamEffect({
          orgId: call.orgId,
          env: { ...env, CLAWQL_MANAGED_TENANT_ID: call.actorTenantId },
        })
      );

    case "fundOrgPool": {
      const org = await getOrg(call.orgId, env);
      if (!org) throw new Error(`Org not found: ${call.orgId}`);
      return appendCreditEntry(
        {
          tenantId: org.poolTenantId,
          kind: "grant",
          deltaCents: call.amountCents,
          idempotencyKey: call.idempotencyKey,
          note: "two-server-test-grant",
        },
        env
      );
    }

    case "allocateCredits": {
      const org = await getOrg(call.orgId, env);
      if (!org) throw new Error(`Org not found: ${call.orgId}`);
      return transferCredits(
        {
          fromTenantId: org.poolTenantId,
          toTenantId: call.toMemberTenantId,
          amountCents: call.amountCents,
          note: `org-allocation:${call.actorTenantId}`,
          idempotencyKey: call.idempotencyKey,
        },
        env
      );
    }

    case "getCreditBalance":
      return getCreditAccount(call.tenantId, env);

    case "issueApiKey":
      return Effect.runPromise(
        issueManagedKeyEffect({
          orgId: call.orgId,
          subjectId: call.subjectId,
          name: call.name,
          scope: call.scope,
          env,
        })
      );

    case "listApiKeys":
      return Effect.runPromise(listManagedKeysEffect({ orgId: call.orgId, env }));

    case "validateApiKey": {
      const path = await Effect.runPromise(
        resolveManagedStorePathEffect({
          orgId: call.orgId,
          segments: ["Auth", "api-keys.json"],
          env,
        })
      );
      const store = createIssuedApiKeyStore({ path });
      return Effect.runPromise(store.validate(call.secret));
    }

    case "revokeApiKey":
      return Effect.runPromise(
        revokeManagedKeyEffect({ orgId: call.orgId, keyId: call.keyId, env })
      );

    case "issuePairingCode":
      return Effect.runPromise(
        issuePairingCodeEffect({ orgId: call.orgId, ownerUserId: call.ownerUserId, env })
      );

    case "consumePairingCode":
      return Effect.runPromise(
        consumePairingCodeEffect({
          code: call.code,
          label: call.label,
          platform: call.platform,
          runnerVersion: call.runnerVersion,
          env,
        })
      );

    case "authenticateRunner":
      return Effect.runPromise(
        authenticateRunnerTokenEffect({ token: call.token, touch: call.touch, env })
      );

    case "listRunners":
      return Effect.runPromise(listRunnersEffect({ orgId: call.orgId, env }));

    case "revokeRunner":
      return Effect.runPromise(
        revokeRunnerEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          actorUserId: call.actorUserId,
          actorIsAdmin: call.actorIsAdmin,
          env,
        })
      );

    case "bindSessionToRunner":
      return Effect.runPromise(
        bindAgentChatSessionToRunnerEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          runnerId: call.runnerId,
          env,
        })
      );

    case "enqueueRunnerCommand":
      return Effect.runPromise(
        enqueueRunnerCommandEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          envelope: call.envelope,
          env,
        })
      );

    case "ackAndListRunnerCommands":
      return Effect.runPromise(
        acknowledgeAndListRunnerCommandsEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          ack: call.ack,
          env,
        })
      );

    case "applyRunnerEvents": {
      const auth = await Effect.runPromise(
        authenticateRunnerTokenEffect({ token: call.token, touch: false, env })
      );
      return Effect.runPromise(
        applyRunnerEventsEffect({
          orgId: auth.orgId,
          runner: auth.runner,
          envelopes: call.envelopes,
          env,
        })
      );
    }

    case "readPartial":
      return Effect.runPromise(
        readAgentChatPartialEffect({ orgId: call.orgId, sessionId: call.sessionId, env })
      );

    case "loadDataPolicy":
      return Effect.runPromise(loadManagedDocumentDataPolicyEffect({ orgId: call.orgId, env }));

    case "loadDataPolicyBundle":
      return Effect.runPromise(
        loadManagedDocumentDataPolicyBundleEffect({ orgId: call.orgId, env })
      );

    case "saveDataPolicy":
      return Effect.runPromise(
        saveManagedDocumentDataPolicyEffect({
          session: {
            ...MOCK_MANAGED_SESSION,
            orgId: call.orgId,
            userId: call.userId,
            role: "Billing admin",
          },
          documents: call.documents,
          allowedProviders: call.allowedProviders,
          env,
        })
      );

    case "decideDocumentRelease": {
      const policy = await Effect.runPromise(
        loadManagedDocumentDataPolicyEffect({ orgId: call.orgId, env })
      );
      return decideDocumentRelease({
        policy,
        labels: call.labels,
        isDocument: call.isDocument,
        destination: call.destination,
      });
    }

    case "markPrivateThread": {
      const vault = await Effect.runPromise(
        resolveDashboardManagedHomeEffect({ orgId: call.orgId, env })
      );
      await Effect.runPromise(
        markAgentChatThreadUsedPrivateNoteEffect({ vault, sessionId: call.sessionId })
      );
      return { ok: true };
    }

    case "isPrivateThread": {
      const vault = await Effect.runPromise(
        resolveDashboardManagedHomeEffect({ orgId: call.orgId, env })
      );
      return Effect.runPromise(
        agentChatThreadUsedPrivateNoteEffect({ vault, sessionId: call.sessionId })
      );
    }

    case "createGuestLink":
      return Effect.runPromise(
        createAgentChatGuestLinkEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          actorUserId: call.actorUserId,
          actor: call.actor,
          env,
        })
      );

    case "readGuestView":
      return Effect.runPromise(
        readAgentChatGuestViewEffect({ orgId: call.orgId, token: call.token, env })
      );

    case "revokeGuestLink":
      return Effect.runPromise(
        revokeAgentChatGuestLinkEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          linkId: call.linkId,
          actorUserId: call.actorUserId,
          actor: call.actor,
          env,
        })
      );

    case "listGuestLinks":
      return Effect.runPromise(
        listAgentChatGuestLinksEffect({ orgId: call.orgId, sessionId: call.sessionId, env })
      );

    case "rememberControlResult":
      await Effect.runPromise(
        rememberRunnerControlResultEffect({
          orgId: call.orgId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          row: {
            requestId: call.requestId,
            runnerId: call.runnerId,
            sessionId: call.sessionId,
            at: call.nowIso ?? new Date().toISOString(),
            ok: call.ok,
            error: call.error,
            payloadJson: call.payloadJson,
          },
          env,
        })
      );
      return { ok: true };

    case "takeControlResult":
      return Effect.runPromise(
        takeRunnerControlResultEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          requestId: call.requestId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );

    case "deleteExpiredControlResults":
      return Effect.runPromise(
        deleteExpiredControlResultsEffect({
          orgId: call.orgId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );

    case "sweepExpiredRunnerCommands":
      return Effect.runPromise(
        sweepExpiredRunnerCommandsEffect({
          orgId: call.orgId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );

    case "readTerminalChunksAfter": {
      resetListPostgresJsonObjectsByPathsStatsForTests();
      resetListPostgresJsonObjectsByPrefixCallCountForTests();
      resetJsonObjectFileReadCountForTests();
      const result = await Effect.runPromise(
        readHostedTerminalChunksAfterEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          afterSeq: call.afterSeq,
          env,
        })
      );
      return result
        ? {
            ...result,
            exactPathsQueryCalls: listPostgresJsonObjectsByPathsCallCountForTests(),
            exactPathsRowsReturned: listPostgresJsonObjectsByPathsRowCountForTests(),
            prefixQueryCalls: listPostgresJsonObjectsByPrefixCallCountForTests(),
            fileReadCalls: jsonObjectFileReadCountForTests(),
          }
        : null;
    }

    case "failNextTerminalDelete":
      failNextHostedTerminalDeleteForTests(call.count ?? 1);
      return { ok: true };

    case "failNextDeleteSessionJournalSave":
      failNextDeleteSessionJournalSaveForTests(call.count ?? 1);
      return { ok: true };

    case "deleteChatSession":
      return Effect.runPromise(
        deleteAgentChatSessionEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          actor: call.actorUserId,
          actorUserId: call.actorUserId,
          isAdmin: call.isAdmin === true,
          env: call.hostedMode === true ? { ...env, CLAWQL_MANAGED_MULTI_TENANT: "1" } : env,
        })
      );

    case "sweepExpiredControlResults": {
      resetListPostgresJsonStatePathsCallCountForTests();
      const deleted = await Effect.runPromise(
        sweepExpiredControlResultsEffect({
          orgId: call.orgId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );
      return {
        deleted,
        listPathsCalls: listPostgresJsonStatePathsCallCountForTests(),
      };
    }

    case "appendAuditChainEntry":
      return Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          entry: call.entry,
          retry: call.retry,
          env,
        })
      );

    case "loadAuditChainRecords":
      return Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId: call.orgId, env }));

    case "verifyAuditChain":
      return Effect.runPromise(verifyManagedAuditChainEffect({ orgId: call.orgId, env }));

    case "listManagedAudit":
      return Effect.runPromise(listManagedAuditEffect({ orgId: call.orgId, env }));

    case "addOrRotateConnectionAccount": {
      const authTime = Math.floor(Date.now() / 1000);
      const payload = Buffer.from(JSON.stringify({ auth_time: authTime })).toString("base64url");
      return Effect.runPromise(
        addOrRotateConnectionAccountEffect({
          session: {
            ...MOCK_MANAGED_SESSION,
            orgId: call.orgId,
            userId: call.userId,
            role: "Billing admin",
            mode: "mock",
            accessToken: `hdr.${payload}.sig`,
          },
          providerId: call.providerId,
          secret: call.secret,
          accountId: call.accountId,
          env,
        })
      );
    }

    case "removeConnectionAccount":
      return Effect.runPromise(
        removeConnectionAccountEffect({
          session: {
            ...MOCK_MANAGED_SESSION,
            orgId: call.orgId,
            userId: call.userId,
            role: "Billing admin",
            mode: "mock",
          },
          accountId: call.accountId,
          env,
        })
      );

    case "listConnectionAccounts":
      return Effect.runPromise(listConnectionAccountsEffect({ orgId: call.orgId, env }));

    case "listEnabledConnectionProviders":
      return Effect.runPromise(listEnabledConnectionProvidersEffect({ orgId: call.orgId, env }));

    case "resolveConnectionProviderEnv":
      return resolveOrgConnectionProviderEnvAsync(call.orgId, env, {
        rootHome: env.CLAWQL_HOME,
        ttlMs: call.ttlMs,
      });

    case "reset":
      invalidateOrgConnectionSecretsCache();
      await resetStatePostgresPoolForTests();
      return { ok: true };

    case "rememberPreviewFrame":
      return Effect.runPromise(
        rememberPreviewFrameEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          runnerId: call.runnerId,
          ownerUserId: call.ownerUserId,
          previewId: call.previewId,
          frameSeq: call.frameSeq,
          mimeType: "image/jpeg",
          dataBase64: call.dataBase64,
          sha256: call.sha256,
          width: call.width,
          height: call.height,
          url: call.url,
          title: call.title,
          nowMs: call.nowMs,
          ttlMs: call.ttlMs,
          env,
        })
      );

    case "readPreviewFrame": {
      const frame = await Effect.runPromise(
        readPreviewFrameEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          actorUserId: call.actorUserId,
          runnerId: call.runnerId,
          nowMs: call.nowMs,
          env,
        })
      );
      if (!frame) return null;
      return {
        orgId: frame.orgId,
        sessionId: frame.sessionId,
        runnerId: frame.runnerId,
        ownerUserId: frame.ownerUserId,
        previewId: frame.previewId,
        frameSeq: frame.frameSeq,
        sha256: frame.sha256,
        width: frame.width,
        height: frame.height,
        url: frame.url,
        title: frame.title,
        dataBase64: frame.bytes.toString("base64"),
      };
    }

    case "clearPreviewFrame":
      await Effect.runPromise(
        clearPreviewFrameEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          env,
        })
      );
      return { ok: true };

    case "purgeExpiredPreviewFrames":
      return Effect.runPromise(
        purgeExpiredPreviewFramesEffect({
          orgId: call.orgId,
          nowMs: call.nowMs,
          env,
        })
      );

    case "shutdown":
      await resetStatePostgresPoolForTests();
      return { ok: true };
  }
}

function sendIpc(payload: unknown): void {
  if (typeof process.send === "function") {
    process.send(payload);
  }
}

export function startTwoServerWorker(options?: {
  readonly onShutdown?: () => Promise<void>;
}): void {
  const keepAlive = setInterval(() => undefined, 60_000);

  process.on("message", (raw: unknown) => {
    const req = raw as WorkerRpcRequest | null;
    if (!req || typeof req.id !== "number" || !req.call) return;
    void handleCall(req.call)
      .then(async (value) => {
        if (req.call.op === "shutdown") {
          clearInterval(keepAlive);
          await options?.onShutdown?.();
        }
        const res: WorkerRpcResponse = { id: req.id, ok: true, value };
        sendIpc(res);
        if (req.call.op === "shutdown") {
          setTimeout(() => process.exit(0), 10);
        }
      })
      .catch((cause: unknown) => {
        const bodyError =
          cause &&
          typeof cause === "object" &&
          "body" in cause &&
          (cause as { body?: { error?: unknown } }).body &&
          typeof (cause as { body?: { error?: unknown } }).body?.error === "string"
            ? String((cause as { body?: { error?: unknown } }).body?.error)
            : "";
        const message =
          (cause instanceof Error && cause.message ? cause.message : "") ||
          bodyError ||
          String(cause);
        const status =
          cause && typeof cause === "object" && "status" in cause
            ? Number((cause as { status?: unknown }).status)
            : undefined;
        const res: WorkerRpcResponse = {
          id: req.id,
          ok: false,
          error: message,
          status: Number.isFinite(status) ? status : undefined,
        };
        sendIpc(res);
      });
  });

  sendIpc({
    ready: true,
    pid: process.pid,
    home: process.env.CLAWQL_HOME ?? "",
  });
}

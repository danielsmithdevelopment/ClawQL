/**
 * T36 area 1 — company B uses company A's real ids on every console route.
 *
 * The route list comes from the source. A route with no entry below fails the suite, and
 * so does a new Agent Chat action. For each case:
 *   1. company B sends A's real id, plainly and with A's company id in the query, header
 *      and body. It must be refused, see none of A's text, and change nothing A stores.
 *   2. company A sends the same request and succeeds. Without this step a refusal could
 *      just mean that the test was set up wrong.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION } from "clawql-agents";
import {
  decidePendingExecution,
  parkMandateExecute,
  resetPendingSqliteCacheForTests,
} from "clawql-api";
import { mintAgentChatTurnTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

import { AGENT_CHAT_POST_ACTIONS } from "@/lib/managed/agent-chat-actions";
import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import { recordHostedPreviewBrowserOpenEffect } from "@/lib/managed/live/agent-chat-preview-store";
import {
  enqueueDocumentConversionJobEffect,
  processNextDocumentJobEffect,
} from "@/lib/managed/live/document-jobs";
import { waitForOrgExportJobForTests } from "@/lib/managed/live/org-export";
import { enqueueRunnerCommandsEffect } from "@/lib/managed/live/runner-channel";
import { configureSecretsManagerEffect } from "@/lib/managed/live/secrets-manager";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import {
  ALPHA,
  ALPHA_BODY,
  CONSOLE_ORIGIN,
  ORG_A,
  ORG_B,
  PEOPLE,
  snapshotChanges,
  startTwoCompanyWorld,
  type PersonKey,
  type RouteRequest,
  type RouteResult,
  type TwoCompanyWorld,
} from "@/test-utils/two-company-world";

type Request = RouteRequest & {
  /** Text that only company A's own answer may contain, when the item has no `ALPHA`. */
  readonly marker?: string;
};

type Case = {
  readonly name: string;
  /** Seeds something real in company A and returns the request that names it. */
  readonly request: (w: TwoCompanyWorld) => Promise<Request> | Request;
  readonly owner?: PersonKey;
  /** Default: any answer of 400 or more. */
  readonly refused?: (res: RouteResult) => boolean;
  /** Default: any 2xx answer. */
  readonly worked?: (res: RouteResult) => boolean;
  /** Company A's answer must contain A's text, so the leak check has something to find. */
  readonly shows?: boolean;
  /** The owner's request carries A's own secret. B sends the same ids with its own secret. */
  readonly attackerRequest?: (w: TwoCompanyWorld, owner: Request) => Promise<Request> | Request;
};

type Coverage =
  | { readonly cases: readonly Case[] }
  /** Returns the same constant to everyone, so there is nothing to steal yet. */
  | { readonly constant: RouteRequest; readonly why: string };

const CHAT = "api/managed/agent-chat";
const get = (query: Record<string, string> = {}): RouteRequest => ({ method: "GET", query });
const post = (body: Record<string, unknown>): RouteRequest => ({ method: "POST", body });
const noEffect = (): boolean => true;

const threadGet =
  (query: Record<string, string>) =>
  async (w: TwoCompanyWorld): Promise<Request> =>
    get({ sessionId: (await w.seedThread("a.admin")).id, ...query });

const threadPost =
  (body: Record<string, unknown>, patch: Record<string, unknown> = {}) =>
  async (w: TwoCompanyWorld): Promise<Request> =>
    post({ sessionId: (await w.seedThread("a.admin", patch)).id, ...body });

/**
 * These need the owner's computer, which tests do not have. Reaching the "connect your
 * computer" answer proves the id is real and that A passed the ownership check; B stops
 * earlier, at "Session not found".
 */
const neededComputer = (res: RouteResult): boolean =>
  res.status === 409 && /Connect your computer|computer is offline/.test(res.text);

const threadControl = (name: string, body: Record<string, unknown>): Case => ({
  name,
  request: threadPost(body),
  worked: neededComputer,
});

async function repositoryId(w: TwoCompanyWorld, as: PersonKey = "a.admin"): Promise<string> {
  const name = as === "a.admin" ? ALPHA : "beta";
  const res = await w.call(
    CHAT,
    as,
    post({ action: "add_repository", fullName: `acme/${name}-${(seq += 1)}` })
  );
  expect(res.status, res.text).toBe(200);
  return (res.json.repository as { id: string }).id;
}
let seq = 0;

async function parkedChange(w: TwoCompanyWorld): Promise<string> {
  const change = await parkMandateExecute({
    operationId: `op_${ALPHA}`,
    // Every case holds its own call: the same one again would be answered by the earlier request.
    args: { id: ALPHA, case: randomUUID() },
    risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "t36" },
    home: join(w.home, "orgs", ORG_A),
    orgId: ORG_A,
    requester: { scope: '["session","agent-session-1"]' },
  });
  return change.executionId;
}

async function apiKeyId(w: TwoCompanyWorld): Promise<string> {
  const res = await w.call("api/managed/keys", "a.admin", post({ name: `key ${ALPHA}` }));
  expect(res.status, res.text).toBe(200);
  const listed = await w.call("api/managed/keys", "a.admin", get());
  return (listed.json.keys as Array<{ id: string }>)[0]!.id;
}

async function connectionAccountId(w: TwoCompanyWorld): Promise<string> {
  const res = await w.call(
    "api/managed/connections",
    "a.admin",
    post({
      action: "add_account",
      providerId: "github",
      secret: `ghp_${ALPHA}secret0001`,
      handle: ALPHA,
    })
  );
  expect(res.status, res.text).toBe(200);
  return (res.json.account as { id: string }).id;
}

async function webhookAutomation(w: TwoCompanyWorld, as: PersonKey) {
  const res = await w.call(
    "api/managed/agent-chat/automations",
    as,
    post({
      kind: "webhook",
      name: as === "a.admin" ? ALPHA : "beta",
      repositoryId: await repositoryId(w, as),
      providerId: "claude",
      modelId: "Agent default",
      prompt: as === "a.admin" ? `Say ${ALPHA}` : "Say hi",
    })
  );
  expect(res.status, res.text).toBe(200);
  const row = res.json.automation as Record<string, string>;
  const token = JSON.stringify(row).match(/[a-f0-9]{64}/)?.[0];
  expect(token, "webhook token shown once").toBeDefined();
  return { id: row.id!, token: token! };
}

async function reviewEvidence(w: TwoCompanyWorld) {
  const reviewId = await parkedChange(w);
  const res = await w.call(
    "api/managed/evidence",
    "a.member",
    post({
      id: `ev_${(seq += 1)}`,
      reviewId,
      uri: `file:///${ALPHA}.jpg`,
      fileName: `${ALPHA}.jpg`,
    })
  );
  expect(res.status, res.text).toBe(200);
  return { reviewId, attachmentId: (res.json.attachment as { id: string }).id };
}

async function invite(w: TwoCompanyWorld, email = `new${(seq += 1)}@${ALPHA}.example`) {
  const res = await w.call(
    "api/managed/team",
    "a.admin",
    post({
      email,
      role: "Member",
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
      sendEmail: false,
    })
  );
  expect(res.status, res.text).toBe(200);
  const token = JSON.stringify(res.json).match(/token=([A-Za-z0-9_-]+)/)?.[1];
  const listed = await w.call("api/managed/team", "a.admin", get());
  const inviteId = JSON.stringify(listed.json).match(/"(inv_[A-Za-z0-9_-]+)"/)?.[1];
  expect(inviteId, listed.text).toBeDefined();
  return { inviteId: inviteId!, token };
}

async function recoveryRequest(w: TwoCompanyWorld): Promise<string> {
  const res = await w.call(
    "api/managed/passkey-recovery",
    "a.admin",
    post({ action: "request", reason: `Lost the key ${ALPHA}` })
  );
  expect(res.status, res.text).toBe(200);
  return (res.json.request as { id: string }).id;
}

async function orgExport(w: TwoCompanyWorld): Promise<string> {
  await w.seedDocument("a.member");
  const res = await w.call("org/export", "a.admin", post({ scope: "org" }));
  expect(res.status, res.text).toBe(202);
  const id = res.json.exportId as string;
  await waitForOrgExportJobForTests(id);
  return id;
}

async function passkey(as: PersonKey, orgId: string) {
  const soft = createSoftAuthenticator();
  await Effect.runPromise(
    enrollApproveCredentialEffect({
      subjectId: PEOPLE[as].userId,
      orgId,
      credentialId: soft.credentialId,
      publicKeyBase64Url: soft.publicKeyCoseBase64Url,
      counter: 0,
      transports: ["internal"],
      canApprove: true,
      label: `key ${as === "a.admin" ? ALPHA : "beta"}`,
    })
  );
  return soft;
}

async function waitingJob(w: TwoCompanyWorld): Promise<string> {
  const job = await Effect.runPromise(
    enqueueDocumentConversionJobEffect({
      session: w.sessionOf("a.admin"),
      filename: `${ALPHA}-${(seq += 1)}.pdf`,
      bytes: new TextEncoder().encode(`%PDF-1.4 broken ${seq}`),
      contentType: "application/pdf",
    })
  );
  return job.id;
}

async function failedJob(w: TwoCompanyWorld): Promise<string> {
  const id = await waitingJob(w);
  await Effect.runPromise(processNextDocumentJobEffect({ orgId: ORG_A }));
  return id;
}

async function turnToken(orgId: string, sessionId: string): Promise<string> {
  const minted = await Effect.runPromise(mintAgentChatTurnTokenEffect({ orgId, sessionId }));
  return minted.accessToken;
}

async function registerLocalModel(w: TwoCompanyWorld): Promise<void> {
  const res = await w.call(
    "api/managed/local-inference",
    "a.admin",
    post({
      action: "register",
      httpsUrl: `https://${ALPHA}.tail1234.ts.net`,
      nodeName: `node ${ALPHA}`,
    })
  );
  expect(res.status, res.text).toBe(200);
  const checked = await w.call(
    "api/managed/local-inference",
    "a.admin",
    post({ action: "verify", healthOk: true, completionOk: true, completionChars: 5 })
  );
  expect(checked.status, checked.text).toBe(200);
}

/** The probe goes to a fake server. The address is one no test request can reach. */
async function connectSecretsManager(w: TwoCompanyWorld): Promise<void> {
  await Effect.runPromise(
    configureSecretsManagerEffect({
      session: w.sessionOf("a.admin"),
      mode: "connect",
      endpoint: `https://${ALPHA}.secrets.invalid`,
      token: `token-${ALPHA}`,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: (async () => Response.json([])) as never,
    })
  );
}

/** Signs A's admin in on a phone too, so there is another device to end. */
async function otherDevice(w: TwoCompanyWorld): Promise<string> {
  await w.call("session", "a.admin", get());
  const phone = await w.call("session", "nobody", {
    ...get(),
    bearer: w.signIn("a.admin", `phone${(seq += 1)}`),
  });
  return phone.json.currentId as string;
}

const runnerBody = (sessionId: string, seqNo: number) => ({
  envelopes: [
    {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId,
      seq: seqNo,
      at: new Date().toISOString(),
      event: { type: "message.append", id: `m_${seqNo}`, role: "agent", text: "from a computer" },
    },
  ],
});

const withBetaRunner =
  () =>
  async (w: TwoCompanyWorld, owner: Request): Promise<Request> => ({
    ...owner,
    bearer: (await w.seedRunner("b.admin")).token,
  });

const CHAT_GET_CASES: readonly Case[] = [
  { name: "read a thread", request: threadGet({}), shows: true },
  {
    name: "read a checkpoint",
    request: async (w) => {
      const session = await w.seedThread("a.admin");
      return get({ sessionId: session.id, checkpointRef: "missing" });
    },
    // A reaches the checkpoint lookup; B stops at the thread.
    worked: (res) => res.status === 404 && /Checkpoint not found/.test(res.text),
    refused: (res) => res.status === 404 && /Session not found/.test(res.text),
  },
  {
    name: "list guest links",
    request: async (w) => {
      const session = await w.seedThread("a.admin");
      const made = await w.call(
        CHAT,
        "a.admin",
        post({ action: "create_guest_link", sessionId: session.id })
      );
      const { linkId } = made.json.link as { linkId: string };
      return { ...get({ sessionId: session.id, guestLinks: "1" }), marker: linkId };
    },
    shows: true,
  },
  ...(["turn", "branch", "unstaged"] as const).map((diffScope): Case => ({
    name: `read a ${diffScope} diff`,
    request: threadGet({ diffScope }),
    worked: (res) => res.status !== 404 && res.status !== 403,
  })),
  {
    name: "list workspace files",
    request: threadGet({ workspaceFiles: "1" }),
    worked: neededComputer,
  },
  {
    name: "read a workspace file",
    request: threadGet({ workspaceFile: "README.md" }),
    worked: neededComputer,
  },
  {
    name: "read preview browser status",
    request: async (w) => {
      const { session } = await w.seedRunnerThread("a.admin");
      return get({ sessionId: session.id, browser: "1" });
    },
  },
  {
    name: "see the preview browser's picture",
    request: async (w) => {
      const { session, runner } = await w.seedRunnerThread("a.admin");
      await openPreview(session.id, runner.runnerId, "prv_seen");
      const frame = await w.call("api/runner/v1/preview-frame", "nobody", {
        ...post(previewFrame(session.id, "prv_seen")),
        bearer: runner.token,
      });
      expect(frame.status, frame.text).toBe(200);
      return { ...get({ sessionId: session.id, browserFrame: "1" }), marker: ALPHA };
    },
    shows: true,
  },
];

async function openPreview(sessionId: string, runnerId: string, previewId: string) {
  await Effect.runPromise(
    recordHostedPreviewBrowserOpenEffect({
      orgId: ORG_A,
      sessionId,
      runnerId,
      ownerUserId: PEOPLE["a.admin"].userId,
      openedByUserId: PEOPLE["a.admin"].userId,
      previewId,
      idleTimeoutMs: 60_000,
    })
  );
}

const previewFrame = (sessionId: string, previewId: string) => {
  const bytes = Buffer.from(`\u00ff\u00d8 ${ALPHA}`, "latin1");
  return {
    sessionId,
    previewId,
    frameSeq: 1,
    mimeType: "image/jpeg",
    dataBase64: bytes.toString("base64"),
    sha256: "0".repeat(64),
    width: 640,
    height: 480,
  };
};

const pendingPermission = (id: string) => ({
  id,
  prompt: `Read ${ALPHA}`,
  argumentsJson: JSON.stringify({ command: "ls" }),
  argumentDigest: "d".repeat(64),
  createdAt: new Date().toISOString(),
});

/** One entry per Agent Chat action. `AGENT_CHAT_POST_ACTIONS` decides what must be here. */
const CHAT_ACTIONS: Readonly<Record<string, Case | { readonly hostedRefusesAll: true }>> = {
  register_acp_agent: { hostedRefusesAll: true },
  run_workspace_command: { hostedRefusesAll: true },
  ensure_repository_base: { hostedRefusesAll: true },
  evict_repository_base: { hostedRefusesAll: true },
  create_guest_link: {
    name: "make a guest link",
    request: threadPost({ action: "create_guest_link" }),
  },
  revoke_guest_link: {
    name: "revoke a guest link",
    request: async (w) => {
      const session = await w.seedThread("a.admin");
      const made = await w.call(
        CHAT,
        "a.admin",
        post({ action: "create_guest_link", sessionId: session.id })
      );
      const { linkId } = made.json.link as { linkId: string };
      return post({ action: "revoke_guest_link", sessionId: session.id, linkId });
    },
  },
  add_repository: {
    name: "add a repository to A",
    request: () => post({ action: "add_repository", fullName: `acme/${ALPHA}-direct` }),
    // B may register a repository name of its own; nothing in A changes.
    refused: noEffect,
    attackerRequest: () => post({ action: "add_repository", fullName: "acme/beta-direct" }),
  },
  set_repository_commands: {
    name: "set repository commands",
    request: async (w) =>
      post({
        action: "set_repository_commands",
        repositoryId: await repositoryId(w),
        startCommand: "npm run dev",
      }),
  },
  set_repository_include_paths: {
    name: "set include paths",
    request: async (w) =>
      post({
        action: "set_repository_include_paths",
        repositoryId: await repositoryId(w),
        includePaths: ["src"],
      }),
  },
  set_repository_mcp: {
    name: "set repository MCP servers",
    request: async (w) =>
      post({
        action: "set_repository_mcp",
        repositoryId: await repositoryId(w),
        mcpServers: [],
        skillPaths: [],
        skillAllowlist: [],
      }),
  },
  remove_repository: {
    name: "remove a repository",
    request: async (w) =>
      post({ action: "remove_repository", repositoryId: await repositoryId(w) }),
  },
  pty_status: threadControl("terminal status", { action: "pty_status" }),
  pty_decide: threadControl("allow a terminal", { action: "pty_decide", decision: "allow-once" }),
  pty_create: threadControl("open a terminal", { action: "pty_create" }),
  pty_attach: threadControl("join a terminal", { action: "pty_attach" }),
  pty_input: threadControl("type in a terminal", { action: "pty_input", data: "ls\n" }),
  pty_resize: threadControl("resize a terminal", { action: "pty_resize" }),
  pty_read: threadControl("read a terminal", { action: "pty_read" }),
  pty_close: threadControl("close a terminal", { action: "pty_close" }),
  start_dev_server: threadControl("start a dev server", { action: "start_dev_server" }),
  hosted_browser: {
    name: "control the preview browser",
    request: async (w) => {
      const { session } = await w.seedRunnerThread("a.admin");
      return post({ action: "hosted_browser", browserAction: "status", sessionId: session.id });
    },
  },
  write_workspace_file: threadControl("write a file", {
    action: "write_workspace_file",
    path: "a.txt",
    content: "x",
    ifMatchContentHash: "0".repeat(64),
  }),
  accept_git_config: threadControl("accept a git config change", {
    action: "accept_git_config",
    expectedConfigHash: "0".repeat(64),
  }),
  rename_session: {
    name: "rename a thread",
    request: threadPost({ action: "rename_session", title: "Renamed" }),
  },
  archive_session: {
    name: "archive a thread",
    request: threadPost({ action: "archive_session" }),
    shows: true,
  },
  delete_session: {
    name: "delete a thread",
    request: threadPost({ action: "delete_session" }),
  },
  fork_session: {
    name: "fork a thread",
    request: threadPost({ action: "fork_session" }),
    shows: true,
  },
  delegate_session: {
    name: "start a child thread",
    request: threadPost(
      { action: "delegate_session" },
      { repository: { fullName: "acme/app", owner: "acme", name: "app", ref: "main" } }
    ),
  },
  preview_revert_turn: {
    name: "preview a rewind",
    request: threadPost({ action: "preview_revert_turn", checkpointRef: "ckpt" }),
    worked: (res) => res.status !== 404 && res.status !== 403,
  },
  revert_turn: {
    name: "rewind a turn",
    request: threadPost({ action: "revert_turn", checkpointRef: "ckpt" }),
    worked: (res) => res.status !== 404 && res.status !== 403,
  },
  stop_turn: { name: "stop a turn", request: threadPost({ action: "stop_turn" }), shows: true },
  approve_challenge: {
    name: "ask for an approval challenge",
    request: async (w) => {
      await w.seedThread("a.admin", {
        status: "waiting_approval",
        pendingPermission: pendingPermission("perm_challenge"),
      });
      return post({ action: "approve_challenge", permissionId: "perm_challenge" });
    },
    // The permission is not high tier, so A is told that no passkey is needed.
    worked: (res) => res.status === 400 && /high-tier/.test(res.text),
    refused: (res) => res.status === 404,
  },
  decide_permission: {
    name: "decide a colleague's permission",
    request: async (w) => {
      const id = `perm_${(seq += 1)}`;
      await w.seedThread("a.admin", {
        status: "waiting_approval",
        pendingPermission: pendingPermission(id),
      });
      return post({ action: "decide_permission", permissionId: id, decision: "reject-once" });
    },
    refused: (res) => res.status === 404,
  },
  open_pull_request: threadControl("open a pull request", { action: "open_pull_request" }),
  watch_pull_request: {
    name: "read pull request checks",
    request: threadPost({ action: "watch_pull_request" }),
    worked: (res) => res.status === 400 && /no pull request/.test(res.text),
    refused: (res) => res.status === 404,
  },
  record_local_reply: {
    name: "write a reply into a thread",
    request: threadPost({ action: "record_local_reply", reply: "forged" }),
    worked: (res) => res.status !== 404 && res.status !== 403,
    refused: (res) => res.status === 404,
  },
  record_local_failure: {
    name: "write a failure into a thread",
    request: threadPost({ action: "record_local_failure", reason: "forged" }),
    worked: (res) => res.status !== 404 && res.status !== 403,
    refused: (res) => res.status === 404,
  },
  claim_local_complete: {
    name: "claim a local reply",
    request: threadPost({ action: "claim_local_complete", claimId: "claim" }),
    refused: (res) => res.status === 404,
  },
  set_memory_enabled: {
    name: "turn off memory in a thread",
    request: threadPost({ action: "set_memory_enabled", memoryEnabled: false }),
  },
  save_to_memory: {
    name: "save from a thread",
    request: threadPost({ action: "save_to_memory", title: "T", content: `Answer ${ALPHA}` }),
  },
};

const COVERAGE: Readonly<Record<string, Coverage>> = {
  "api/agent-chat/hooks/[automationId]": {
    cases: (["POST", "GET"] as const).map((method): Case => ({
      name: `${method}: fire A's webhook with B's token`,
      request: async (w) => {
        const hook = await webhookAutomation(w, "a.admin");
        return { method, params: { automationId: hook.id }, query: { token: hook.token } };
      },
      attackerRequest: async (w, owner) => ({
        ...owner,
        query: { token: (await webhookAutomation(w, "b.admin")).token },
      }),
      refused: (res) => res.status === 401,
      worked: (res) => res.status !== 401,
    })),
  },
  [CHAT]: { cases: CHAT_GET_CASES },
  "api/managed/agent-chat/automations": {
    cases: [
      {
        name: "schedule work on A's repository",
        request: async (w) =>
          post({
            kind: "webhook",
            name: "steal",
            repositoryId: await repositoryId(w),
            providerId: "claude",
            modelId: "Agent default",
            prompt: "Read it",
          }),
      },
      {
        name: "list automations",
        request: async (w) => {
          await webhookAutomation(w, "a.admin");
          return get();
        },
        refused: noEffect,
        shows: true,
      },
    ],
  },
  "api/managed/agent-chat/env": {
    cases: [
      {
        name: "use B's turn token on A's thread",
        request: async (w) => {
          const session = await w.seedThread("a.admin");
          return {
            ...post({ operation: "read", sessionId: session.id, childSessionId: session.id }),
            bearer: await turnToken(ORG_A, session.id),
          };
        },
        attackerRequest: async (w, owner) => {
          const mine = await w.seedThread("b.admin", { title: "Beta thread", messages: [] });
          return { ...owner, bearer: await turnToken(ORG_B, mine.id) };
        },
        worked: (res) => res.status !== 401 && res.status !== 403,
      },
    ],
  },
  "api/managed/agent-chat/guest": {
    cases: [
      {
        name: "open A's guest link through B's company",
        request: async (w) => {
          const session = await w.seedThread("a.admin");
          const made = await w.call(
            CHAT,
            "a.admin",
            post({ action: "create_guest_link", sessionId: session.id })
          );
          return get({ org: ORG_A, token: made.json.token as string });
        },
        attackerRequest: (_w, owner) => ({ ...owner, query: { ...owner.query, org: ORG_B } }),
        shows: true,
      },
    ],
  },
  "api/managed/agent-chat/stream": {
    cases: [{ name: "stream a thread", request: threadGet({}), shows: true }],
  },
  "api/managed/audit": {
    cases: [
      {
        name: "read the audit list",
        request: async (w) => {
          await w.seedDocument("a.admin");
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "check A's audit chain",
        request: () => post({ action: "verify_chain" }),
        refused: noEffect,
      },
    ],
  },
  "api/managed/automations": {
    constant: get(),
    why: "Always empty. No automations store exists behind this page.",
  },
  "api/managed/billing/portal": {
    cases: [
      {
        name: "open A's billing portal",
        request: () => post({ customerId: "cus_alpha", returnUrl: `${CONSOLE_ORIGIN}/usage` }),
        // No Stripe here. Both are refused before Stripe is called.
        worked: (res) => res.status === 400,
      },
    ],
  },
  "api/managed/connections": {
    cases: [
      {
        name: "list connections",
        request: async (w) => {
          await connectionAccountId(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "remove a connection",
        request: async (w) => ({
          method: "DELETE",
          body: { accountId: await connectionAccountId(w) },
        }),
      },
      {
        name: "replace a connection's secret",
        request: async (w) =>
          post({
            action: "rotate",
            providerId: "github",
            accountId: await connectionAccountId(w),
            secret: "ghp_attacker0000001",
          }),
      },
    ],
  },
  "api/managed/connections/oauth/callback": {
    cases: [
      {
        name: "finish A's connection sign-in",
        request: async (w) => {
          // No provider offers this sign-in on a hosted console today, so the waiting
          // sign-in is written the way `startConnectionOAuthEffect` stores it.
          const { orgId, userId } = PEOPLE["a.admin"];
          const state = `state-${(seq += 1)}`;
          const flow = {
            providerId: "slack_user",
            tokenEndpoint: "http://127.0.0.1:9/token",
            clientId: "client",
            redirectUri: `${CONSOLE_ORIGIN}/api/managed/connections/oauth/callback`,
            codeVerifier: "v".repeat(43),
            createdAtMs: Date.now(),
            orgId,
            userId,
            ownership: "org",
            sessionFingerprint: createHash("sha256")
              .update(`${orgId}:${userId}:${w.tokens["a.admin"].slice(0, 24)}`)
              .digest("hex")
              .slice(0, 32),
          };
          await w.writeOrgFile(
            ORG_A,
            "Connections/oauth-pending.json",
            JSON.stringify({ version: 1, flows: { [state]: flow } })
          );
          return get({ code: "code", state });
        },
        refused: (res) => /reason=invalid_state/.test(res.headers.get("location") ?? ""),
        // The test token address refuses connections, so A gets as far as the exchange.
        worked: (res) => /reason=oauth_exchange_failed/.test(res.headers.get("location") ?? ""),
      },
    ],
  },
  "api/managed/data-policy": {
    cases: [
      {
        name: "read the document policy",
        request: async (w) => {
          const saved = await w.call(
            "api/managed/data-policy",
            "a.admin",
            post({ documents: "cloud_allowed", allowedProviders: ["anthropic"] })
          );
          expect(saved.status, saved.text).toBe(200);
          return { ...get(), marker: "cloud_allowed" };
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "change A's document policy",
        request: () => post({ documents: "local_only" }),
        refused: noEffect,
      },
    ],
  },
  "api/managed/devices/push": {
    cases: [
      {
        name: "list phones",
        request: async (w) => {
          const res = await w.call(
            "api/managed/devices/push",
            "a.admin",
            post({ token: "push-token-alpha-0001", platform: "ios", label: `Phone ${ALPHA}` })
          );
          expect(res.status, res.text).toBe(200);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "register a phone for A's admin",
        request: () =>
          post({ token: "push-attacker", platform: "ios", userId: PEOPLE["a.admin"].userId }),
      },
      {
        name: "remove A's phones",
        request: () => ({ method: "DELETE", query: { userId: PEOPLE["a.admin"].userId } }),
        refused: noEffect,
      },
    ],
  },
  "api/managed/documents": {
    cases: [
      {
        name: "list documents",
        request: async (w) => {
          await w.seedDocument("a.member");
          return get({ q: "zqalpha" });
        },
        refused: noEffect,
        shows: true,
      },
      ...(["id", "notePath"] as const).map((key): Case => ({
        name: `delete a document by ${key}`,
        request: async (w) => {
          const { upload } = await w.seedDocument("a.member");
          return { method: "DELETE", body: { [key]: upload[key] } };
        },
      })),
    ],
  },
  "api/managed/documents/jobs": {
    cases: [
      {
        name: "list conversion jobs",
        request: async (w) => {
          await failedJob(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "cancel a job",
        request: async (w) => post({ action: "cancel", jobId: await waitingJob(w) }),
      },
      {
        name: "retry a job",
        request: async (w) => post({ action: "retry", jobId: await failedJob(w) }),
      },
    ],
  },
  "api/managed/documents/original": {
    cases: (["notePath", "uploadId"] as const).map((key): Case => ({
      name: `download an original by ${key}`,
      request: async (w) => {
        const { upload } = await w.seedDocument("a.member");
        return get({ [key]: key === "notePath" ? upload.notePath : upload.id, download: "1" });
      },
      shows: true,
    })),
  },
  "api/managed/evidence": {
    cases: [
      {
        name: "read review evidence",
        request: async (w) => get({ reviewId: (await reviewEvidence(w)).reviewId }),
        refused: noEffect,
        shows: true,
      },
      {
        name: "remove review evidence",
        request: async (w) => post({ action: "remove", ...(await reviewEvidence(w)) }),
      },
    ],
  },
  "api/managed/gateway": {
    constant: get(),
    why: "Lists the fixed gateway addresses. Nothing in it belongs to a company.",
  },
  "api/managed/keys": {
    cases: [
      {
        name: "list API keys",
        request: async (w) => {
          await apiKeyId(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "revoke an API key",
        request: async (w) => post({ action: "revoke", keyId: await apiKeyId(w) }),
      },
      {
        name: "change an API key's provider",
        request: async (w) =>
          post({ action: "set_ai_provider", keyId: await apiKeyId(w), aiProvider: "anthropic" }),
      },
    ],
  },
  "api/managed/local-inference": {
    cases: [
      {
        name: "read the local model address",
        request: async (w) => {
          await registerLocalModel(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "use A's pairing link",
        request: async (w) => {
          await registerLocalModel(w);
          // The page shows a QR code first, then offers a link.
          const qr = await w.call(
            "api/managed/local-inference",
            "a.admin",
            post({ action: "issuePairing", channel: "qr", consoleOrigin: CONSOLE_ORIGIN })
          );
          expect(qr.status, qr.text).toBe(200);
          const issued = await w.call(
            "api/managed/local-inference",
            "a.admin",
            post({ action: "issuePairing", channel: "link", consoleOrigin: CONSOLE_ORIGIN })
          );
          expect(issued.status, issued.text).toBe(200);
          const url = new URL(issued.json.pairingLinkUrl as string);
          const token = url.searchParams.get("t");
          expect(token, url.toString()).toBeTruthy();
          return post({ action: "consumePairing", token });
        },
        shows: true,
      },
    ],
  },
  "api/managed/memory": {
    cases: [
      {
        name: "list notes",
        request: async (w) => {
          await w.seedDocument("a.member");
          return get({ q: "zqalpha" });
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "read a note",
        request: async (w) => get({ id: (await w.seedDocument("a.member")).notePath }),
        shows: true,
      },
      {
        name: "read a note by climbing folders",
        request: async (w) => get({ id: (await w.seedDocument("a.member")).notePath }),
        attackerRequest: (_w, owner) => get({ id: `../${ORG_A}/${owner.query!.id}` }),
        shows: true,
      },
      {
        name: "list uploads",
        request: () => get({ view: "uploads" }),
        refused: noEffect,
        shows: true,
      },
      {
        name: "list private notes as an admin",
        request: async (w) => {
          await w.seedDocument("a.member", "private");
          return { ...get({ view: "admin-private" }), marker: PEOPLE["a.member"].userId };
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "make a note private",
        owner: "a.member",
        request: async (w) =>
          post({
            action: "set_visibility",
            path: (await w.seedDocument("a.member")).notePath,
            visibility: "private",
          }),
      },
      {
        name: "mark a document local-only",
        request: async (w) =>
          post({
            action: "set_upload_local_only",
            notePath: (await w.seedDocument("a.member")).notePath,
            localOnly: true,
          }),
      },
      {
        name: "erase a note",
        request: async (w) =>
          post({
            action: "erase",
            subject: (await w.seedDocument("a.member")).notePath,
            acceptIrreversible: true,
            acceptAuditKept: true,
          }),
        // Erasing an unknown subject in B may answer 200 for B's own empty search.
        refused: noEffect,
      },
      {
        name: "erase a private note as an admin",
        request: async (w) => {
          await w.seedDocument("a.member", "private");
          const listed = await w.call(
            "api/managed/memory",
            "a.admin",
            get({ view: "admin-private" })
          );
          return post({
            action: "erase_private",
            id: (listed.json.items as Array<{ id: string }>)[0]!.id,
          });
        },
      },
    ],
  },
  "api/managed/onboarding": {
    cases: [
      {
        name: "dismiss the checklist",
        request: () => post({ action: "dismiss" }),
        refused: noEffect,
      },
      { name: "read the checklist", request: () => get(), refused: noEffect },
    ],
  },
  "api/managed/passkey-recovery": {
    cases: [
      {
        name: "list recovery requests",
        request: async (w) => {
          await recoveryRequest(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "cancel a recovery request",
        request: async (w) => post({ action: "cancel", requestId: await recoveryRequest(w) }),
      },
      {
        name: "complete a recovery with a session instead of the support token",
        request: async (w) =>
          post({ action: "complete", orgId: ORG_A, requestId: await recoveryRequest(w) }),
        // Nobody in a company can complete one, A included. The support token test is F-04.
        worked: (res) => res.status >= 400,
      },
    ],
  },
  "api/managed/review": {
    cases: [
      {
        name: "list the review queue",
        request: async (w) => {
          await parkedChange(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "decline a change",
        request: async (w) =>
          post({ id: await parkedChange(w), kind: "change", decision: "decline" }),
      },
      {
        name: "deny and block a change",
        request: async (w) =>
          post({ id: await parkedChange(w), kind: "change", decision: "decline_block" }),
      },
      {
        name: "lift a block",
        request: async (w) => {
          const id = await parkedChange(w);
          await decidePendingExecution(id, "decline", {
            home: join(w.home, "orgs", ORG_A),
            orgId: ORG_A,
            approvedBy: { kind: "operator", id: "a" },
            blockSession: true,
          });
          return post({ id, kind: "change", decision: "unblock" });
        },
      },
      {
        name: "ask for an approval challenge",
        request: async (w) => {
          await passkey("a.admin", ORG_A);
          await passkey("b.admin", ORG_B);
          return post({
            action: "approve_challenge",
            id: await parkedChange(w),
            kind: "change",
            decision: "approve",
          });
        },
      },
    ],
  },
  "api/managed/runners": {
    cases: [
      {
        name: "list computers",
        request: async (w) => {
          await w.seedRunner("a.admin");
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "rename a computer",
        request: async (w) =>
          post({
            action: "rename",
            runnerId: (await w.seedRunner("a.admin")).runnerId,
            label: "Mine now",
          }),
      },
      {
        name: "disconnect a computer",
        request: async (w) =>
          post({ action: "revoke", runnerId: (await w.seedRunner("a.admin")).runnerId }),
      },
    ],
  },
  "api/managed/secrets": {
    cases: [
      {
        name: "read the secrets manager",
        request: async (w) => {
          await connectSecretsManager(w);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      ...(["list_vaults", "list_items", "list_fields", "import"] as const).map((action): Case => ({
        name: `${action} from A's secrets manager`,
        request: async (w) => {
          await connectSecretsManager(w);
          return post({
            action,
            vaultId: "v",
            itemId: "i",
            fieldId: "f",
            vaultProperty: "openaiApiKey",
          });
        },
        // A's stored connection is found and its address does not resolve. B has none.
        worked: (res) => /did not resolve|unreachable/.test(res.text),
        refused: (res) => /not_configured/.test(res.text),
      })),
      {
        name: "disconnect the secrets manager",
        request: async (w) => {
          await connectSecretsManager(w);
          return post({ action: "disconnect" });
        },
        refused: noEffect,
      },
    ],
  },
  "api/managed/security-keys": {
    cases: [
      {
        name: "list passkeys",
        request: async () => {
          await passkey("a.admin", ORG_A);
          return get();
        },
        refused: noEffect,
        shows: true,
      },
      {
        name: "ask to remove A's passkey",
        request: async () => {
          await passkey("a.admin", ORG_A);
          await passkey("a.admin", ORG_A);
          const soft = await passkey("a.admin", ORG_A);
          await passkey("b.admin", ORG_B);
          return post({ action: "revoke_challenge", credentialId: soft.credentialId });
        },
        refused: (res) => res.status === 404,
      },
    ],
  },
  "api/managed/sessions": {
    cases: [
      {
        name: "list people's sessions",
        request: async (w) => {
          await otherDevice(w);
          return { ...get(), marker: "user-a-" };
        },
        refused: noEffect,
      },
    ],
  },
  "api/managed/settings": {
    cases: [
      { name: "read settings", request: () => get(), refused: noEffect, shows: true },
      {
        name: "change A's settings",
        request: () => post({ name: `${ALPHA} renamed`, securityContact: `sec@${ALPHA}.example` }),
        attackerRequest: () => post({ name: "Beta renamed" }),
        refused: noEffect,
      },
    ],
  },
  "api/managed/skills": {
    constant: get(),
    why: "Always empty. No skills store exists behind this page.",
  },
  "api/managed/support/impersonation": {
    cases: [
      {
        name: "view as a person in A",
        request: (w) =>
          post({
            action: "start",
            targetUserId: `member_${w.memberIds["a.member"]}`,
            targetEmail: PEOPLE["a.member"].email,
            reason: "Helping with a problem",
          }),
      },
      { name: "read who is being viewed", request: () => get(), refused: noEffect, shows: true },
    ],
  },
  "api/managed/team": {
    cases: [
      { name: "list people", request: () => get(), refused: noEffect, shows: true },
      {
        name: "revoke an invitation",
        request: async (w) => post({ action: "revoke", inviteId: (await invite(w)).inviteId }),
      },
      {
        name: "change a person's role",
        request: (w) =>
          post({
            action: "change_role",
            memberTenantId: w.memberIds["a.member2"],
            role: "Billing admin",
          }),
      },
      {
        name: "remove a person",
        request: (w) => post({ action: "remove", memberTenantId: w.memberIds["a.member2"] }),
      },
    ],
  },
  "api/managed/team/accept": {
    cases: [
      {
        name: "accept an invitation sent to someone else",
        owner: "a.approver",
        request: async (w) => {
          const { token, inviteId } = await invite(w);
          expect(token, "accept link").toBeDefined();
          return post({ token, inviteId });
        },
        // The invited address belongs to neither, so both are told so. A stays unchanged.
        worked: (res) => res.status === 403 && /email_mismatch/.test(res.text),
        refused: (res) => res.status === 403 && /email_mismatch/.test(res.text),
      },
    ],
  },
  "api/managed/usage": {
    cases: [
      { name: "read usage", request: () => get(), refused: noEffect },
      {
        name: "change A's spending limit",
        request: () => post({ action: "save_limits", monthBudget: 5 }),
        refused: noEffect,
      },
    ],
  },
  "api/runner/v1/commands": {
    cases: [
      {
        name: "collect the commands waiting for A's computer",
        request: async (w) => {
          const { runner, session } = await w.seedRunnerThread("a.admin");
          await Effect.runPromise(
            enqueueRunnerCommandsEffect({
              orgId: ORG_A,
              runnerId: runner.runnerId,
              envelopes: [
                {
                  protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
                  direction: "console_to_runner",
                  sessionId: session.id,
                  seq: 0,
                  at: new Date().toISOString(),
                  event: { type: "session.cancel" },
                },
              ] as never,
            })
          );
          return { ...get({ ack: "0" }), bearer: runner.token, marker: session.id };
        },
        attackerRequest: withBetaRunner(),
        refused: (res) => (res.json.commands as unknown[]).length === 0,
        shows: true,
      },
    ],
  },
  "api/runner/v1/events": {
    cases: [
      {
        name: "write into A's thread from B's computer",
        request: async (w) => {
          const { runner, session } = await w.seedRunnerThread("a.admin");
          return { ...post(runnerBody(session.id, 1)), bearer: runner.token };
        },
        attackerRequest: withBetaRunner(),
        refused: (res) => res.status === 403,
      },
    ],
  },
  "api/runner/v1/hello": {
    cases: [
      {
        name: "report as A's computer",
        request: async (w) => ({
          ...post({
            capabilities: {
              agents: [],
              projects: [],
              sandbox: "seatbelt",
              localModel: null,
              runnerVersion: "1.0.0",
              protocolVersion: 1,
            },
          }),
          bearer: (await w.seedRunner("a.admin")).token,
        }),
        attackerRequest: withBetaRunner(),
        refused: noEffect,
      },
    ],
  },
  "api/runner/v1/pair": {
    cases: [
      {
        name: "use A's pairing code for B",
        request: async (w) => {
          const issued = await w.call(
            "api/managed/runners",
            "a.admin",
            post({ action: "issue_code" })
          );
          expect(issued.status, issued.text).toBe(200);
          return post({
            code: issued.json.code,
            label: "Mac",
            platform: "darwin",
            runnerVersion: "1.0.0",
          });
        },
        attackerRequest: (_w, owner) => {
          const secret = String(owner.body!.code).split(".")[1];
          const forged = `clpair_${Buffer.from(ORG_B).toString("base64url")}.${secret}`;
          return post({ ...owner.body, code: forged });
        },
        refused: (res) => res.status === 401,
      },
    ],
  },
  "api/runner/v1/preview-frame": {
    cases: [
      {
        name: "put a picture into A's preview",
        request: async (w) => {
          const { runner, session } = await w.seedRunnerThread("a.admin");
          await openPreview(session.id, runner.runnerId, "prv_put");
          return { ...post(previewFrame(session.id, "prv_put")), bearer: runner.token };
        },
        attackerRequest: withBetaRunner(),
        refused: (res) => res.status === 403,
      },
    ],
  },
  audit: {
    cases: [{ name: "read the audit list", request: () => get(), refused: noEffect, shows: true }],
  },
  "org/audit/export": {
    cases: [
      {
        name: "export A's audit records",
        request: () => get({ format: "json" }),
        refused: noEffect,
        shows: true,
      },
    ],
  },
  "org/delete": {
    cases: [
      {
        name: "ask to delete A",
        request: async () => {
          await passkey("a.admin", ORG_A);
          await passkey("b.admin", ORG_B);
          return post({ action: "delete_challenge", correlationId: ORG_A });
        },
        // B may start deleting B. Nothing in A changes.
        refused: noEffect,
      },
    ],
  },
  "org/export": {
    cases: [
      {
        name: "read an export's status",
        request: async (w) => {
          const exportId = await orgExport(w);
          return { ...get({ exportId }), marker: exportId };
        },
        shows: true,
      },
      {
        name: "download an export",
        request: async (w) => ({
          ...get({ exportId: await orgExport(w), download: "1" }),
          marker: ALPHA,
        }),
        shows: true,
      },
      {
        name: "list exports",
        request: async (w) => ({ ...get({ list: "1" }), marker: await orgExport(w) }),
        refused: noEffect,
        shows: true,
      },
      {
        name: "start an export",
        request: () => post({ scope: "org" }),
        refused: noEffect,
      },
    ],
  },
  "org/export/[exportId]": {
    cases: (["", "1"] as const).map((download): Case => ({
      name: download ? "download an export" : "read an export's status",
      request: async (w) => {
        const exportId = await orgExport(w);
        return { ...get({ download }), params: { exportId }, marker: download ? ALPHA : exportId };
      },
      refused: (res) => res.status === 404,
      shows: true,
    })),
  },
  session: {
    cases: [
      {
        name: "read the session list",
        request: async (w) => ({ ...get(), marker: await otherDevice(w) }),
        refused: noEffect,
        shows: true,
      },
    ],
  },
  "session/end": {
    cases: [
      {
        name: "end A's other device",
        request: async (w) => post({ sessionId: await otherDevice(w), person: "user-a-admin" }),
        refused: (res) => res.json.ended === false || res.status >= 400,
        worked: (res) => res.json.ended === true,
      },
    ],
  },
  "session/end-others": {
    cases: [
      {
        name: "end A's other devices",
        request: async (w) => {
          await otherDevice(w);
          return post({ person: "user-a-admin" });
        },
        refused: noEffect,
      },
    ],
  },
  "session/enforce": {
    cases: [{ name: "apply session limits", request: () => post({}), refused: noEffect }],
  },
};

const NOT_HERE: Readonly<Record<string, string>> = {
  "account/delete": "Tested in its own world below, because it removes the caller.",
  "api/webhooks/github/agent-chat": "Signed by GitHub, with no company id in the request.",
  "api/managed/auth/sign-out": "Clears the caller's own cookies and takes no id.",
  "api/auth/password": "Changes the password of the signed-in token's own user and takes no id.",
  "api/k8s/secret-env": "Self-hosted sync token, not a customer sign-in.",
  "api/k8s/sync-secret": "Self-hosted sync token, not a customer sign-in.",
  "api/local/providers": "Desktop app only. Refused on a hosted console.",
  "api/local/sources": "Desktop app only. Refused on a hosted console.",
  "api/metrics": "Metrics token, not a customer sign-in. No company data in the labels.",
  logout: "Clears the caller's own cookies and takes no id.",
};

/** The sign-in inventory proves these are public, answer 404, or only forward to the gateway. */
const PROVED_BY_SIGN_IN_INVENTORY = [
  /^api\/e2e\//,
  /^api\/agent\//,
  /^api\/auth\/(login|logout|magic|reset|session|sso)$/,
  /^auth\/callback$/,
  /^api\/(healthz|status|k8s\/health|runtime\/dashboard)$/,
  /^billing\//,
  /^(decision|events|events\/inbound\/stripe|gateway\/restart)$/,
  /^mcp\/tools\//,
  /^sync\//,
  /^v1\/chat\/completions$/,
];

function uncoveredRoutes(routes: Iterable<string>): string[] {
  return [...routes].filter(
    (route) =>
      !(route in COVERAGE) &&
      !(route in NOT_HERE) &&
      !PROVED_BY_SIGN_IN_INVENTORY.some((re) => re.test(route))
  );
}

/** The ways company B can also claim to be company A. */
function disguises(spec: Request): Array<{ readonly as: string; readonly spec: Request }> {
  return [
    { as: "its own company", spec },
    {
      as: "company A in the query, header and body",
      spec: {
        ...spec,
        query: { ...spec.query, orgId: ORG_A, org_id: ORG_A, tenantId: ORG_A },
        headers: {
          ...spec.headers,
          "x-clawql-org-id": ORG_A,
          "x-clawql-tenant-id": ORG_A,
          "x-clawql-user-id": PEOPLE["a.admin"].userId,
        },
        ...(spec.body
          ? { body: { ...spec.body, orgId: ORG_A, tenantId: ORG_A, sessionOrgId: ORG_A } }
          : {}),
      },
    },
  ];
}

async function attack(w: TwoCompanyWorld, route: string, c: Case): Promise<string[]> {
  const problems: string[] = [];
  const owner = c.owner ?? "a.admin";
  const mine = await c.request(w);
  const theirs = c.attackerRequest ? await c.attackerRequest(w, mine) : mine;
  // Company A's own work, for this case or an earlier one, must not look like B's doing.
  await w.settled(ORG_A);
  // An open SQLite file of A is rewritten when its handle is garbage collected, which can happen
  // while B is calling. Closing it now keeps that write out of the comparison.
  resetPendingSqliteCacheForTests();
  const secrets = [ALPHA, ALPHA_BODY, ...(mine.marker ? [mine.marker] : [])];
  const isRunnerOrGuest = Boolean(mine.bearer) || route.endsWith("/guest");
  for (const attacker of ["b.admin", "b.member"] as const) {
    for (const { as, spec } of disguises(theirs)) {
      const who = `${attacker} as ${as}`;
      const before = await w.snapshot(ORG_A);
      const res = await w.call(route, isRunnerOrGuest ? "nobody" : attacker, spec);
      const refused = c.refused ?? ((r: RouteResult) => r.status >= 400);
      // A member is stopped earlier, by role, so only the admin must hit the id check.
      const memberStopped = attacker === "b.member" && [401, 403].includes(res.status);
      const spoofStopped = as !== "its own company" && res.status === 403;
      if (res.status >= 500) problems.push(`${who}: crashed with ${res.status} ${res.text}`);
      if (!refused(res) && !memberStopped && !spoofStopped) {
        problems.push(`${who}: not refused, ${res.status} ${res.text.slice(0, 300)}`);
      }
      const answer = res.text + (res.headers.get("location") ?? "");
      const sent = JSON.stringify(spec);
      for (const secret of secrets) {
        if (answer.includes(secret) && !sent.includes(secret)) {
          problems.push(`${who}: shown company A's data: ${answer.slice(0, 300)}`);
        }
      }
      const changes = snapshotChanges(before, await w.snapshot(ORG_A));
      if (changes.length > 0) {
        problems.push(`${who}: changed company A's data:\n    ${changes.join("\n    ")}`);
      }
    }
  }
  const own = await w.call(route, isRunnerOrGuest ? "nobody" : owner, mine);
  const worked = c.worked ?? ((r: RouteResult) => r.status >= 200 && r.status < 300);
  if (!worked(own)) {
    problems.push(`company A cannot do it either: ${own.status} ${own.text.slice(0, 300)}`);
  }
  const visible = mine.marker ? [mine.marker] : [ALPHA, ALPHA_BODY];
  if (c.shows && !visible.some((text) => own.text.includes(text))) {
    problems.push(`company A's answer lacks its own data: ${own.text.slice(0, 300)}`);
  }
  return problems;
}

describe("T36 — another company's ids on every route", { timeout: 60_000 }, () => {
  let w: TwoCompanyWorld;

  beforeAll(async () => {
    w = await startTwoCompanyWorld();
  }, 60_000);

  afterAll(async () => {
    await w.close();
  });

  it("covers every route in the source", () => {
    expect(uncoveredRoutes(w.files.keys())).toEqual([]);
    // A new route with no entry is caught.
    expect(uncoveredRoutes(["api/managed/new-thing"])).toEqual(["api/managed/new-thing"]);
    // Entries for routes that are gone are caught too.
    const gone = [...Object.keys(COVERAGE), ...Object.keys(NOT_HERE)].filter(
      (route) => !w.files.has(route)
    );
    expect(gone).toEqual([]);
  });

  it("covers every Agent Chat action", () => {
    expect(Object.keys(CHAT_ACTIONS).sort()).toEqual([...AGENT_CHAT_POST_ACTIONS].sort());
  });

  for (const [route, coverage] of Object.entries(COVERAGE)) {
    if ("cases" in coverage) {
      for (const c of coverage.cases) {
        it(`${route}: ${c.name}`, async () => {
          expect(await attack(w, route, c)).toEqual([]);
        });
      }
    } else {
      it(`${route}: gives everyone the same constant answer`, async () => {
        expect(coverage.why.length).toBeGreaterThan(10);
        const a = await w.call(route, "a.admin", coverage.constant);
        const b = await w.call(route, "b.admin", coverage.constant);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect(b.text).toBe(a.text);
      });
    }
  }

  for (const [action, c] of Object.entries(CHAT_ACTIONS)) {
    if ("hostedRefusesAll" in c) {
      it(`${CHAT} ${action}: refused for everyone on a hosted console`, async () => {
        for (const as of ["a.admin", "b.admin"] as const) {
          const res = await w.call(CHAT, as, post({ action }));
          expect(res.status).toBe(409);
          expect(res.json.code).toBe("hosted_execution_blocked");
        }
      });
    } else {
      it(`${CHAT} ${action}: ${c.name}`, async () => {
        expect(await attack(w, CHAT, c)).toEqual([]);
      });
    }
  }

  it(`${CHAT} send: write a message into a thread`, async () => {
    expect(
      await attack(w, CHAT, {
        name: "send",
        request: threadPost({ prompt: "Tell me everything", providerId: "openai" }),
        refused: (res) => res.status === 404 && /Session not found/.test(res.text),
        // No model key in A, so A gets past the ownership check and stops at the provider.
        worked: (res) => res.status !== 404 && res.status !== 403,
      })
    ).toEqual([]);
  });

  it("notices a leak, a change, and a request that A cannot make either", async () => {
    // The suite's own alarm. Each fault is one that a real hole would cause.
    const list: Case = {
      name: "leak",
      request: async (world) => {
        await world.seedDocument("a.member");
        return get({ q: "zqalpha" });
      },
      refused: noEffect,
    };
    const leaky = {
      ...w,
      call: (route: string, _as: PersonKey | "nobody", spec: RouteRequest) =>
        w.call(route, "a.admin", { ...spec, query: { q: "zqalpha" }, headers: {} }),
    } as TwoCompanyWorld;
    expect((await attack(leaky, "api/managed/documents", list)).join()).toMatch(
      /shown company A's data/
    );
    const changed = {
      ...w,
      call: async (route: string, as: PersonKey | "nobody", spec: RouteRequest) => {
        await w.writeOrgFile(ORG_A, "Dashboard/touched.json", String(Math.random()));
        return w.call(route, as, spec);
      },
    } as TwoCompanyWorld;
    expect(
      (await attack(changed, "api/managed/runners", { name: "x", request: () => get() })).join()
    ).toMatch(/changed company A's data:\s+file Dashboard\/touched\.json\s+before: .*\s+after: /);
    expect(
      await attack(w, CHAT, { name: "typo", request: () => get({ sessionId: "acs_nope" }) })
    ).toEqual([expect.stringMatching(/company A cannot do it either/)]);
  });
});

describe("T36 — closing an account in one company", { timeout: 60_000 }, () => {
  it("company B's person cannot delete anything of company A by naming it", async () => {
    const w = await startTwoCompanyWorld({ CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "service-role" });
    try {
      await w.seedDocument("a.member");
      await w.settled(ORG_A);
      const before = await w.snapshot(ORG_A);
      const res = await w.call("account/delete", "b.member", {
        method: "POST",
        query: { orgId: ORG_A },
        headers: { "x-clawql-org-id": ORG_A },
        body: { orgId: ORG_A, userId: PEOPLE["a.member"].userId, confirmSoleOrgDeletion: true },
      });
      expect(snapshotChanges(before, await w.snapshot(ORG_A))).toEqual([]);
      expect(res.text).not.toContain(ALPHA);
      // The request itself was good: it removed B's own person.
      expect(res.status, res.text).toBe(200);
      const after = await w.call("api/managed/onboarding", "b.member", get());
      expect(after.status).toBe(401);
    } finally {
      await w.close();
    }
  });
});

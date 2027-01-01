"use client";

import type { ApiKeyItem, ConnectionItem } from "@/lib/managed/fixtures";
import type { ApprovalPolicyRow, ReviewBlock, ReviewItem } from "@/lib/managed/fixtures-ops";
import type { ManagedAutomationsBundle } from "@/lib/managed/live/automations";
import type { ManagedGatewayBundle } from "@/lib/managed/live/gateway";
import type { ManagedMemoryResult, ManagedMemoryUpload } from "@/lib/managed/live/memory";
import type { OnboardingChecklistState } from "@/lib/managed/live/onboarding-checklist";
import type { ManagedSessionRow } from "@/lib/managed/live/sessions";
import type { ManagedSettingsBundle } from "@/lib/managed/live/settings";
import type { ManagedSkillsBundle } from "@/lib/managed/live/skills";
import type {
  ManagedTeamApprover,
  ManagedTeamGroup,
  ManagedTeamPerson,
  ManagedTeamRole,
} from "@/lib/managed/live/team";
import type { ManagedUsageSnapshot } from "@/lib/managed/live/usage";
// Every call here goes to the console's own API, where 401 means the session is over.
import { managedFetch as fetch } from "@/lib/managed/managed-fetch";

async function getJson<T>(url: string): Promise<T> {
  // A browser's own text for this ("Failed to fetch") tells a customer nothing.
  const res = await fetch(url, { cache: "no-store" }).catch(() => {
    throw new Error("The server did not answer.");
  });
  if (!res.ok) {
    throw new Error(`Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function fetchManagedKeys(): Promise<{
  keys: ApiKeyItem[];
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/keys");
}

export async function fetchManagedConnections(): Promise<{
  connections: ConnectionItem[];
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/connections");
}

export type ConnectionCatalogEntry = {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly authMethods: readonly ("api_key" | "oauth_code" | "oauth_client_credentials")[];
  readonly vaultProperty?: string;
  readonly envKey?: string;
  readonly defaultAuthMethod: "api_key" | "oauth_code" | "oauth_client_credentials";
};

export async function fetchConnectionCatalog(): Promise<ConnectionCatalogEntry[]> {
  const res = await getJson<{ catalog: ConnectionCatalogEntry[] }>(
    "/api/managed/connections?view=catalog"
  );
  return Array.isArray(res.catalog) ? res.catalog : [];
}

export async function enableManagedConnection(input: {
  providerId: string;
}): Promise<{ providerId: string }> {
  const res = await fetch("/api/managed/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "add_connection", providerId: input.providerId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    providerId?: string;
    error?: string;
    code?: string;
  };
  if (!res.ok || !body.providerId) {
    throw new Error(body.error || `Add connection failed (${res.status})`);
  }
  return { providerId: body.providerId };
}

export async function addManagedConnectionAccount(input: {
  providerId: string;
  secret: string;
  handle?: string;
  ownership?: "org" | "personal";
  accountId?: string;
  action?: "add_account" | "rotate";
}): Promise<{ lastFour: string; account: { id: string; lastFour: string } }> {
  const res = await fetch("/api/managed/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: input.action ?? (input.accountId ? "rotate" : "add_account"),
      providerId: input.providerId,
      secret: input.secret,
      handle: input.handle,
      ownership: input.ownership,
      accountId: input.accountId,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    lastFour?: string;
    account?: { id: string; lastFour: string };
    error?: string;
  };
  if (!res.ok || !body.lastFour || !body.account) {
    throw new Error(body.error || `Save account failed (${res.status})`);
  }
  return { lastFour: body.lastFour, account: body.account };
}

export async function removeManagedConnectionAccount(input: {
  accountId: string;
}): Promise<{ ok: true; accountId: string }> {
  const res = await fetch("/api/managed/connections", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: input.accountId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    accountId?: string;
    error?: string;
  };
  if (!res.ok || !body.ok || !body.accountId) {
    throw new Error(body.error || `Remove failed (${res.status})`);
  }
  return { ok: true, accountId: body.accountId };
}

export async function startManagedConnectionOAuth(input: {
  providerId: string;
  ownership?: "org" | "personal";
  handle?: string;
  accountId?: string;
}): Promise<{ authorizationUrl: string; state: string }> {
  const res = await fetch("/api/managed/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "oauth_start",
      providerId: input.providerId,
      ownership: input.ownership,
      handle: input.handle,
      accountId: input.accountId,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    authorizationUrl?: string;
    state?: string;
    error?: string;
  };
  if (!res.ok || !body.authorizationUrl || !body.state) {
    throw new Error(body.error || `OAuth start failed (${res.status})`);
  }
  return { authorizationUrl: body.authorizationUrl, state: body.state };
}

export async function openManagedBillingPortal(returnUrl?: string): Promise<{
  url: string;
  customerId: string;
  source: "live";
}> {
  const res = await fetch("/api/managed/billing/portal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnUrl }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    url?: string;
    customerId?: string;
    source?: "live";
    error?: string;
  };
  if (!res.ok || !body.url || !body.customerId) {
    throw new Error(body.error || `Portal failed (${res.status})`);
  }
  return { url: body.url, customerId: body.customerId, source: "live" };
}

export async function issueManagedKey(input: {
  name: string;
  scope?: string[];
  teamId?: string;
  expiresAt?: string;
}): Promise<{ key: ApiKeyItem; secret: string; source: "live" }> {
  const res = await fetch("/api/managed/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    key?: ApiKeyItem;
    secret?: string;
    source?: "live";
    error?: string;
  };
  if (!res.ok || !body.key || !body.secret) {
    throw new Error(body.error || `Issue failed (${res.status})`);
  }
  return { key: body.key, secret: body.secret, source: "live" };
}

export async function revokeManagedKey(input: { readonly keyId: string }): Promise<void> {
  const res = await fetch("/api/managed/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "revoke", keyId: input.keyId }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Revoke failed (${res.status})`);
  }
}

export async function fetchManagedUsage(): Promise<{
  usage: ManagedUsageSnapshot;
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/usage");
}

export async function fetchManagedMemory(input?: {
  query?: string;
  kind?: string;
  id?: string;
  view?: "uploads";
}): Promise<{
  results?: ManagedMemoryResult[];
  result?: ManagedMemoryResult | null;
  fields?: unknown[];
  uploads?: ManagedMemoryUpload[];
  erasedSubjects?: string[];
  erasurePreview?: unknown;
  source: "live" | "fixture";
  capped?: boolean;
  capMessage?: string | null;
}> {
  const params = new URLSearchParams();
  if (input?.id) params.set("id", input.id);
  if (input?.query) params.set("q", input.query);
  if (input?.kind) params.set("kind", input.kind);
  if (input?.view) params.set("view", input.view);
  const qs = params.toString();
  return getJson(`/api/managed/memory${qs ? `?${qs}` : ""}`);
}

export async function fetchManagedDocumentDataPolicy(): Promise<{
  policy: import("clawql-core/data-policy").DocumentDataPolicy;
  needsAdminChoice: boolean;
  policyLoadFailed?: boolean;
}> {
  return getJson("/api/managed/data-policy");
}

export async function saveManagedDocumentDataPolicy(input: {
  documents: import("clawql-core/data-policy").DocumentDataPolicy["documents"];
  allowedProviders: readonly string[];
}): Promise<import("clawql-core/data-policy").DocumentDataPolicy> {
  const res = await fetch("/api/managed/data-policy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    policy?: import("clawql-core/data-policy").DocumentDataPolicy;
    error?: string;
  };
  if (!res.ok || !body.policy) {
    throw new Error(body.error || `Could not save document policy (${res.status})`);
  }
  return body.policy;
}

export async function setManagedMemoryUploadLocalOnly(input: {
  notePath: string;
  localOnly: boolean;
}): Promise<{ ok: true; notePath: string; localOnly: boolean; labels: readonly string[] }> {
  const res = await fetch("/api/managed/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "set_upload_local_only",
      notePath: input.notePath,
      localOnly: input.localOnly,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    notePath?: string;
    localOnly?: boolean;
    labels?: readonly string[];
    error?: string;
  };
  if (!res.ok || !body.ok || !body.notePath) {
    throw new Error(body.error || `Could not update upload (${res.status})`);
  }
  return {
    ok: true,
    notePath: body.notePath,
    localOnly: body.localOnly === true,
    labels: body.labels ?? [],
  };
}

export async function uploadManagedMemoryFile(
  file: File,
  visibility: "org" | "private" = "org"
): Promise<{
  ok: true;
  source: "live";
  upload: ManagedMemoryUpload;
  notePath: string;
  originalPath?: string;
  needsTextRecognition?: boolean;
  truncated?: boolean;
  notice?: string;
}> {
  const form = new FormData();
  form.append("file", file);
  form.append("visibility", visibility);
  const res = await fetch("/api/managed/memory", {
    method: "POST",
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    source?: "live";
    upload?: ManagedMemoryUpload;
    notePath?: string;
    originalPath?: string;
    needsTextRecognition?: boolean;
    truncated?: boolean;
    notice?: string;
    error?: string;
    message?: string;
  };
  if (!res.ok || !body.ok || !body.upload || !body.notePath) {
    throw new Error(body.message || body.error || `Upload failed (${res.status})`);
  }
  return {
    ok: true,
    source: body.source ?? "live",
    upload: body.upload,
    notePath: body.notePath,
    ...(body.originalPath ? { originalPath: body.originalPath } : {}),
    ...(typeof body.needsTextRecognition === "boolean"
      ? { needsTextRecognition: body.needsTextRecognition }
      : {}),
    ...(typeof body.truncated === "boolean" ? { truncated: body.truncated } : {}),
    ...(body.notice ? { notice: body.notice } : {}),
  };
}

export async function eraseManagedMemoryNote(input: {
  subject: string;
  acceptIrreversible: boolean;
  acceptAuditKept: boolean;
}): Promise<{
  ok: true;
  subject: string;
  jobId: string;
  certificateReady: true;
  certificate: {
    jobId: string;
    pathId: string;
    contentHash: string;
    issuedAt: string;
    notePath: string;
  };
}> {
  const res = await fetch("/api/managed/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "erase",
      subject: input.subject,
      acceptIrreversible: input.acceptIrreversible,
      acceptAuditKept: input.acceptAuditKept,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    subject?: string;
    jobId?: string;
    certificateReady?: true;
    certificate?: {
      jobId: string;
      pathId: string;
      contentHash: string;
      issuedAt: string;
      notePath: string;
    };
    error?: string;
    detail?: string;
  };
  if (!res.ok || !body.ok || !body.certificate || !body.jobId || !body.subject) {
    throw new Error(body.detail || body.error || `Erase failed (${res.status})`);
  }
  return {
    ok: true,
    subject: body.subject,
    jobId: body.jobId,
    certificateReady: true,
    certificate: body.certificate,
  };
}

export async function fetchManagedSessions(): Promise<{
  sessions: ManagedSessionRow[];
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/sessions");
}

export type ManagedAgentChatTurnSource = {
  readonly n: number;
  readonly notePath: string;
  readonly title: string;
  readonly page: number | null;
  readonly location?: string | null;
  readonly snippet: string;
  readonly fromScan?: boolean;
};

export type ManagedAgentChatMessage = {
  readonly id: string;
  readonly role: "operator" | "agent" | "system";
  readonly text: string;
  readonly at: string;
  readonly sources?: readonly ManagedAgentChatTurnSource[];
};

export type ManagedAgentChatActivity = {
  readonly id: string;
  readonly kind: "thought" | "tool" | "status" | "reply";
  readonly title: string;
  readonly detail: string;
  readonly at: string;
  readonly policyDecision?: {
    readonly outcome: "allowed" | "parked" | "blocked";
    readonly ruleId: string | null;
  } | null;
  readonly taintLabels?: readonly string[] | null;
  readonly wormEntryId?: string | null;
  readonly checkpointRef?: string | null;
};

export type ManagedAgentChatChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed" | "renamed";
  readonly diff: string;
  readonly kind?: "text" | "binary" | "too_large";
  readonly renamedFrom?: string | null;
  readonly authoredBy?: "agent" | "person" | null;
};

export type ManagedAgentChatQueuedPrompt = {
  readonly id: string;
  readonly text: string;
  readonly at: string;
};

export type ManagedAgentChatSession = {
  readonly id: string;
  readonly title: string;
  readonly status: "blocked" | "waiting_approval" | "working" | "idle" | "done";
  readonly permissionPolicy: "approval-required";
  readonly codingAgent: string | null;
  readonly providerId: string | null;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly ManagedAgentChatMessage[];
  readonly pendingPermission: {
    readonly id: string;
    readonly prompt: string;
    readonly createdAt: string;
    readonly argumentDigest?: string | null;
    readonly wormEntryId?: string | null;
    readonly argumentsJson?: string | null;
    readonly decision?: "allow-once" | "reject-once" | null;
    readonly decidedBy?: string | null;
    readonly decidedAt?: string | null;
    readonly delivery?: "sent" | "applied" | null;
  } | null;
  readonly pendingGitConfigChange?: {
    readonly reason: string;
    readonly pendingConfigHash: string;
    readonly changedSettings: readonly {
      readonly key: string;
      readonly before: string | null;
      readonly after: string | null;
    }[];
    readonly detectedAt: string;
  } | null;
  readonly workspaceLabel?: string | null;
  readonly activity?: readonly ManagedAgentChatActivity[];
  readonly changes?: readonly ManagedAgentChatChange[];
  readonly queued?: readonly ManagedAgentChatQueuedPrompt[];
  readonly checkpointRef?: string | null;
  readonly lastPermissionDecision?: {
    readonly id: string;
    readonly decision: "allow-once" | "reject-once";
    readonly decidedBy: string;
    readonly decidedAt: string;
    readonly argumentDigest?: string | null;
  } | null;
  /** Track D2: remote runner vs console local CLI fallback. */
  readonly runnerKind?: "remote" | "local_fallback" | null;
  /** Track D2: host label shown in the thread header. */
  readonly hostLabel?: string | null;
  /** T24: thread used local-only document text. */
  readonly localOnly?: boolean;
  /** T43: thread used a private note. Guest links are refused. */
  readonly usedPrivateNote?: boolean;
  /** T15: whether Ontologiql memory is searched on turns in this thread (defaults to true). */
  readonly memoryEnabled?: boolean;
  /** Track C4: pull request opened from this thread. */
  readonly pullRequest?: {
    readonly url: string;
    readonly number: number | null;
    readonly title: string;
    readonly branch: string;
    readonly base: string;
    readonly body: string;
    readonly comments: readonly { readonly author: string; readonly body: string }[];
    readonly reviewers: readonly string[];
    readonly checks?: {
      readonly conclusion: "success" | "failure" | "pending" | "unread";
      readonly failed: readonly string[];
      readonly detail: string;
      readonly sha: string | null;
      readonly at: string;
      readonly source: "github" | null;
      readonly followUpFingerprint: string | null;
    } | null;
  } | null;
  /** ADR 0021 / 0023: repository checkout bound to this thread. */
  readonly repository?: {
    readonly owner: string;
    readonly name: string;
    readonly fullName: string;
    readonly ref: string;
    readonly cloneUrl: string;
    readonly headSha: string | null;
    readonly provisionedAt: string | null;
    readonly refreshNote?: string | null;
    readonly teardownNote?: string | null;
    readonly repositoryId?: string | null;
    readonly materialization?: "cow" | "worktree" | "copy" | "clone" | null;
    readonly baseHeadSha?: string | null;
  } | null;
  /** Soft-archive timestamp; omitted or null when active. */
  readonly archivedAt?: string | null;
  /** Soft-delete timestamp; list/get hide these rows. */
  readonly deletedAt?: string | null;
  readonly keySource?: "org" | null;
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
  readonly lastBrowserCapture?: {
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
  } | null;
  readonly handoffFromSessionId?: string | null;
  readonly parentSessionId?: string | null;
  readonly runnerId?: string | null;
  readonly projectId?: string | null;
};

export type ManagedAgentChatRepository = {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly id?: string;
  readonly baseStatus?: "missing" | "ready" | "refreshing" | "error";
  readonly setupCommand?: string | null;
  readonly checkCommand?: string | null;
  readonly includePaths?: readonly string[];
  readonly startCommand?: string | null;
  readonly mcpServers?: readonly {
    readonly name: string;
    readonly url: string | null;
    readonly command: string | null;
  }[];
  readonly skillPaths?: readonly string[];
  readonly skillAllowlist?: readonly string[];
  readonly source?: "registry" | "github";
};

export type ManagedAgentChatProvider = {
  readonly id: string;
  readonly label: string;
  readonly kind: "local" | "coding-agent" | "cloud-model";
  readonly available: boolean;
  readonly models: readonly string[];
  readonly reason: string | null;
  /** ADR 0022 — org vault vs host env (never secret values). */
  readonly credentialSource?: "org_vault" | "host_env" | "none" | null;
  /** Loopback model base URL for coding agents when configured. */
  readonly baseUrl?: string | null;
};

export async function fetchManagedAgentChat(
  sessionId?: string,
  opts?: { readonly includeArchived?: boolean }
): Promise<{
  sessions?: ManagedAgentChatSession[];
  session?: ManagedAgentChatSession;
  providers: ManagedAgentChatProvider[];
  hostExecution?: boolean;
  browserComplete?: {
    url: string;
    model: string;
    messages: readonly { role: "user" | "assistant"; content: string }[];
  } | null;
  source: "live";
}> {
  const qs = new URLSearchParams();
  if (sessionId) qs.set("sessionId", sessionId);
  if (opts?.includeArchived) qs.set("includeArchived", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return getJson(`/api/managed/agent-chat${suffix}`);
}

export type ManagedAgentChatGuestLink = {
  readonly linkId: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly scope: "read";
  readonly status: "active" | "expired" | "revoked";
  readonly revokedAt: string | null;
};

export async function fetchManagedAgentChatGuestLinks(sessionId: string): Promise<{
  links: readonly ManagedAgentChatGuestLink[];
  source: "live";
}> {
  return getJson(`/api/managed/agent-chat?sessionId=${encodeURIComponent(sessionId)}&guestLinks=1`);
}

export async function createManagedAgentChatGuestLink(input: {
  sessionId: string;
  ttlHours?: number;
  expiresAt?: string;
}): Promise<{
  link: ManagedAgentChatGuestLink;
  token: string;
  path: string;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "create_guest_link",
      sessionId: input.sessionId,
      ttlHours: input.ttlHours,
      expiresAt: input.expiresAt,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    link?: ManagedAgentChatGuestLink;
    token?: string;
    path?: string;
    error?: string;
  };
  if (!res.ok || !body.link || !body.token || !body.path) {
    throw new Error(body.error || `Create guest link failed (${res.status})`);
  }
  return { link: body.link, token: body.token, path: body.path, source: "live" };
}

export async function revokeManagedAgentChatGuestLink(input: {
  sessionId: string;
  linkId: string;
}): Promise<{ link: ManagedAgentChatGuestLink; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "revoke_guest_link",
      sessionId: input.sessionId,
      linkId: input.linkId,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    link?: ManagedAgentChatGuestLink;
    error?: string;
  };
  if (!res.ok || !body.link) {
    throw new Error(body.error || `Revoke guest link failed (${res.status})`);
  }
  return { link: body.link, source: "live" };
}

async function postManagedAgentChatAction(input: {
  readonly action: string;
  readonly sessionId: string;
  readonly title?: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `${input.action} failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function renameManagedAgentChatSession(input: {
  sessionId: string;
  title: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  return postManagedAgentChatAction({
    action: "rename_session",
    sessionId: input.sessionId,
    title: input.title,
  });
}

export async function archiveManagedAgentChatSession(input: {
  sessionId: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  return postManagedAgentChatAction({
    action: "archive_session",
    sessionId: input.sessionId,
  });
}

export async function deleteManagedAgentChatSession(input: {
  sessionId: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  return postManagedAgentChatAction({
    action: "delete_session",
    sessionId: input.sessionId,
  });
}

export async function delegateManagedAgentChatSession(input: {
  sessionId: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  return postManagedAgentChatAction({
    action: "delegate_session",
    sessionId: input.sessionId,
  });
}

export async function forkManagedAgentChatSession(input: {
  sessionId: string;
  handoff?: boolean;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "fork_session",
      sessionId: input.sessionId,
      handoff: input.handoff === true,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `fork_session failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

async function postAgentChatJson<T>(payload: Record<string, unknown>): Promise<T> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error || `Agent Chat request failed (${res.status})`);
  return body;
}

export async function setManagedAgentChatRepositoryCommands(input: {
  repositoryId: string;
  setupCommand: string;
  checkCommand: string;
  startCommand?: string;
}): Promise<void> {
  await postAgentChatJson({
    action: "set_repository_commands",
    repositoryId: input.repositoryId,
    setupCommand: input.setupCommand,
    checkCommand: input.checkCommand,
    startCommand: input.startCommand ?? "",
  });
}

export async function setManagedAgentChatRepositoryIncludePaths(input: {
  repositoryId: string;
  includePaths: readonly string[] | string;
}): Promise<void> {
  await postAgentChatJson({
    action: "set_repository_include_paths",
    repositoryId: input.repositoryId,
    includePaths: input.includePaths,
  });
}

export async function setManagedAgentChatRepositoryMcp(input: {
  repositoryId: string;
  mcpServers: readonly { name: string; url?: string; command?: string }[];
  skillPaths: readonly string[];
  skillAllowlist: readonly string[];
}): Promise<void> {
  await postAgentChatJson({
    action: "set_repository_mcp",
    repositoryId: input.repositoryId,
    mcpServers: input.mcpServers,
    skillPaths: input.skillPaths,
    skillAllowlist: input.skillAllowlist,
  });
}

export async function startManagedAgentChatDevServer(input: { sessionId: string }): Promise<{
  session: ManagedAgentChatSession;
  ports: ManagedAgentChatBrowserPort[];
  pid: number | null;
}> {
  const body = await postAgentChatJson<{
    session?: ManagedAgentChatSession;
    ports?: ManagedAgentChatBrowserPort[];
    pid?: number | null;
  }>({
    action: "start_dev_server",
    sessionId: input.sessionId,
  });
  if (!body.session) throw new Error("Starting the managed dev server did not return a session.");
  return { session: body.session, ports: body.ports ?? [], pid: body.pid ?? null };
}

export type ManagedAgentChatWorkspaceListing = {
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly dir: string;
  readonly query: string;
  readonly truncated: boolean;
  readonly totalSeen: number;
};

export async function fetchManagedAgentChatWorkspaceListing(
  sessionId: string,
  options?: { readonly dir?: string; readonly query?: string }
): Promise<ManagedAgentChatWorkspaceListing> {
  const params = new URLSearchParams({
    sessionId,
    workspaceFiles: "1",
  });
  if (options?.dir?.trim()) params.set("dir", options.dir.trim());
  if (options?.query?.trim()) params.set("query", options.query.trim());
  const body = await getJson<{
    files?: string[];
    directories?: string[];
    dir?: string;
    query?: string;
    truncated?: boolean;
    totalSeen?: number;
  }>(`/api/managed/agent-chat?${params.toString()}`);
  const files = body.files ?? [];
  return {
    files,
    directories: body.directories ?? [],
    dir: body.dir ?? options?.dir?.trim() ?? "",
    query: body.query ?? options?.query?.trim() ?? "",
    truncated: body.truncated === true,
    totalSeen: typeof body.totalSeen === "number" ? body.totalSeen : files.length,
  };
}

export async function fetchManagedAgentChatWorkspaceFiles(
  sessionId: string,
  options?: { readonly dir?: string; readonly query?: string }
): Promise<readonly string[]> {
  const listing = await fetchManagedAgentChatWorkspaceListing(sessionId, options);
  return listing.files;
}

export async function fetchManagedAgentChatWorkspaceFile(
  sessionId: string,
  path: string
): Promise<string> {
  const entry = await fetchManagedAgentChatWorkspaceFileEntry(sessionId, path);
  return entry.content;
}

export async function fetchManagedAgentChatWorkspaceFileEntry(
  sessionId: string,
  path: string
): Promise<{ readonly path: string; readonly content: string; readonly contentHash: string }> {
  const body = await getJson<{
    file?: { path?: string; content?: string; contentHash?: string };
  }>(
    `/api/managed/agent-chat?sessionId=${encodeURIComponent(sessionId)}&workspaceFile=${encodeURIComponent(path)}`
  );
  return {
    path: body.file?.path ?? path,
    content: body.file?.content ?? "",
    contentHash: body.file?.contentHash ?? "",
  };
}

export async function writeManagedAgentChatWorkspaceFile(input: {
  sessionId: string;
  path: string;
  content: string;
  ifMatchContentHash?: string;
}): Promise<{ readonly path: string; readonly contentHash: string }> {
  const body = (await postAgentChatJson({
    action: "write_workspace_file",
    sessionId: input.sessionId,
    path: input.path,
    content: input.content,
    ...(input.ifMatchContentHash !== undefined
      ? { ifMatchContentHash: input.ifMatchContentHash }
      : {}),
  })) as { file?: { path?: string; contentHash?: string } };
  return {
    path: body.file?.path ?? input.path,
    contentHash: body.file?.contentHash ?? "",
  };
}

export async function acceptManagedAgentChatGitConfig(input: {
  sessionId: string;
  expectedConfigHash: string;
}): Promise<{
  readonly session: ManagedAgentChatSession;
  readonly acceptedKeys: readonly string[];
  readonly configHash: string;
}> {
  const body = (await postAgentChatJson({
    action: "accept_git_config",
    sessionId: input.sessionId,
    expectedConfigHash: input.expectedConfigHash,
  })) as {
    session: ManagedAgentChatSession;
    acceptedKeys?: readonly string[];
    configHash?: string;
  };
  return {
    session: body.session,
    acceptedKeys: body.acceptedKeys ?? [],
    configHash: body.configHash ?? input.expectedConfigHash,
  };
}

export type ManagedAgentChatTerminalStatus = {
  available: boolean;
  reason: string | null;
  approval: "required" | "allowed" | "rejected";
  pty: {
    ptyId: string;
    sessionId: string;
    cwd: string;
    cols: number;
    rows: number;
    alive: boolean;
    scrollback: string;
    chunks?: readonly { readonly seq: number; readonly data: string }[];
    incremental?: boolean;
    seq: number;
    closedReason?: string | null;
  } | null;
  hostLabel: string | null;
};

export type ManagedAgentChatPtySnapshot = NonNullable<ManagedAgentChatTerminalStatus["pty"]>;

export async function fetchManagedAgentChatTerminal(
  sessionId: string
): Promise<ManagedAgentChatTerminalStatus> {
  const body = await postAgentChatJson<{ terminal?: ManagedAgentChatTerminalStatus }>({
    action: "pty_status",
    sessionId,
  });
  if (!body.terminal) throw new Error("Terminal status was not returned.");
  return body.terminal;
}

export async function decideManagedAgentChatTerminal(input: {
  sessionId: string;
  decision: "allow-once" | "reject-once";
}): Promise<ManagedAgentChatTerminalStatus> {
  const body = await postAgentChatJson<{ terminal?: ManagedAgentChatTerminalStatus }>({
    action: "pty_decide",
    sessionId: input.sessionId,
    decision: input.decision,
  });
  if (!body.terminal) throw new Error("Terminal decision was not saved.");
  return body.terminal;
}

export async function attachManagedAgentChatTerminal(input: {
  sessionId: string;
  cols?: number;
  rows?: number;
}): Promise<ManagedAgentChatPtySnapshot> {
  const body = await postAgentChatJson<{ pty?: ManagedAgentChatPtySnapshot }>({
    action: "pty_attach",
    sessionId: input.sessionId,
    cols: input.cols,
    rows: input.rows,
  });
  if (!body.pty) throw new Error("Terminal did not attach.");
  return body.pty;
}

export async function writeManagedAgentChatTerminal(input: {
  sessionId: string;
  data: string;
}): Promise<ManagedAgentChatPtySnapshot> {
  const body = await postAgentChatJson<{ pty?: ManagedAgentChatPtySnapshot }>({
    action: "pty_input",
    sessionId: input.sessionId,
    data: input.data,
  });
  if (!body.pty) throw new Error("Terminal did not accept input.");
  return body.pty;
}

export async function resizeManagedAgentChatTerminal(input: {
  sessionId: string;
  cols: number;
  rows: number;
}): Promise<ManagedAgentChatPtySnapshot> {
  const body = await postAgentChatJson<{ pty?: ManagedAgentChatPtySnapshot }>({
    action: "pty_resize",
    sessionId: input.sessionId,
    cols: input.cols,
    rows: input.rows,
  });
  if (!body.pty) throw new Error("Terminal did not resize.");
  return body.pty;
}

export async function readManagedAgentChatTerminal(input: {
  sessionId: string;
  afterSeq?: number;
}): Promise<ManagedAgentChatPtySnapshot> {
  const body = await postAgentChatJson<{ pty?: ManagedAgentChatPtySnapshot }>({
    action: "pty_read",
    sessionId: input.sessionId,
    afterSeq: input.afterSeq,
  });
  if (!body.pty) throw new Error("Terminal did not return scrollback.");
  return body.pty;
}

export async function closeManagedAgentChatTerminal(input: {
  sessionId: string;
  reason?: string;
}): Promise<{ closed: boolean; ptyId: string | null }> {
  const body = await postAgentChatJson<{ closed?: boolean; ptyId?: string | null }>({
    action: "pty_close",
    sessionId: input.sessionId,
    ...(input.reason ? { reason: input.reason } : {}),
  });
  return { closed: body.closed === true, ptyId: body.ptyId ?? null };
}

export async function runManagedAgentChatWorkspaceCommand(input: {
  sessionId: string;
  command?: string;
  kind: "setup" | "check" | "shell";
}): Promise<ManagedAgentChatSession> {
  const body = await postAgentChatJson<{ session?: ManagedAgentChatSession }>({
    action: "run_workspace_command",
    sessionId: input.sessionId,
    command: input.command ?? "",
    kind: input.kind,
  });
  if (!body.session) throw new Error("Command did not return a session.");
  return body.session;
}

export type ManagedAgentChatBrowserPort = {
  port: number;
  address: string;
  pid: number | null;
  cwd: string | null;
  url: string;
};

export type ManagedAgentChatBrowserStatus = {
  available: boolean;
  running: boolean;
  approval?: "required" | "allowed" | "rejected";
  browserApproval?: "required" | "allowed" | "rejected";
  devServerApproval?: "required" | "allowed" | "rejected";
  storedStartCommand?: string | null;
  storedStartCommandHash?: string | null;
  url: string | null;
  title?: string | null;
  viewport?: { width: number; height: number };
  reason: string | null;
  ports: ManagedAgentChatBrowserPort[];
  devServerRunning?: boolean;
  devServerPid?: number | null;
  frameSeq?: number;
};

export async function fetchManagedAgentChatBrowserStatus(
  sessionId: string
): Promise<ManagedAgentChatBrowserStatus> {
  return getJson(`/api/managed/agent-chat?sessionId=${encodeURIComponent(sessionId)}&browser=1`);
}

export async function postManagedAgentChatBrowser(input: {
  sessionId: string;
  action: string;
  target?: "browser" | "dev_server" | "all";
  decision?: "allow-once" | "reject-once";
  expectedCommandHash?: string;
  url?: string;
  port?: number;
  width?: number;
  height?: number;
  reason?: string;
  input?: Record<string, unknown>;
  x?: number;
  y?: number;
  frameWidth?: number;
  frameHeight?: number;
}): Promise<{
  session?: ManagedAgentChatSession;
  capture?: ManagedAgentChatSession["lastBrowserCapture"];
  draft?: string;
  status?: ManagedAgentChatBrowserStatus;
  closed?: boolean;
  error?: string;
  message?: string;
}> {
  return postAgentChatJson({
    action: "hosted_browser",
    sessionId: input.sessionId,
    browserAction: input.action,
    target: input.target,
    decision: input.decision,
    expectedCommandHash: input.expectedCommandHash,
    url: input.url,
    port: input.port,
    width: input.width,
    height: input.height,
    reason: input.reason,
    input: input.input,
    x: input.x,
    y: input.y,
    frameWidth: input.frameWidth,
    frameHeight: input.frameHeight,
  });
}

export type ManagedPairedComputer = {
  readonly id: string;
  readonly ownerUserId: string;
  readonly label: string;
  readonly platform: "darwin" | "linux";
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
  readonly online: boolean;
  readonly revokedAt: string | null;
  readonly mine: boolean;
  readonly capabilities: {
    agents: { id: string; label: string; available: boolean; reason: string | null }[];
    projects: { id: string; name: string }[];
    sandbox: "seatbelt" | "none";
    localModel: { httpsUrl: string; modelId: string; ready: boolean } | null;
    runnerVersion: string;
    protocolVersion: number;
    files?: boolean;
    terminal?: boolean;
    preview?: boolean;
    rewind?: boolean;
    diffs?: boolean;
    pullRequests?: boolean;
  } | null;
};

export async function fetchManagedPairedComputers(): Promise<readonly ManagedPairedComputer[]> {
  const body = await getJson<{ runners?: ManagedPairedComputer[] }>("/api/managed/runners");
  return body.runners ?? [];
}

export async function issueManagedComputerPairingCode(): Promise<{
  code: string;
  expiresAt: string;
  command: string;
}> {
  const res = await fetch("/api/managed/runners", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "issue_code" }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    code?: string;
    expiresAt?: string;
    command?: string;
    error?: string;
  };
  if (!res.ok || !body.code || !body.expiresAt || !body.command) {
    throw new Error(body.error || `Could not create a pairing code (${res.status})`);
  }
  return { code: body.code, expiresAt: body.expiresAt, command: body.command };
}

export async function renameManagedComputer(input: {
  runnerId: string;
  label: string;
}): Promise<void> {
  const res = await fetch("/api/managed/runners", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "rename", runnerId: input.runnerId, label: input.label }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error || `Could not rename (${res.status})`);
}

export async function revokeManagedComputer(input: { runnerId: string }): Promise<void> {
  const res = await fetch("/api/managed/runners", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "revoke", runnerId: input.runnerId }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error || `Could not disconnect (${res.status})`);
}

export type ManagedAgentChatCheckpoint = {
  readonly id: string;
  readonly sessionId: string;
  readonly at: string;
  readonly messageId: string | null;
  readonly changes: readonly ManagedAgentChatChange[];
};

export async function fetchManagedAgentChatCheckpoint(input: {
  sessionId: string;
  checkpointRef: string;
}): Promise<{ checkpoint: ManagedAgentChatCheckpoint; source: "live" }> {
  const qs = new URLSearchParams({
    sessionId: input.sessionId,
    checkpointRef: input.checkpointRef,
  });
  return getJson(`/api/managed/agent-chat?${qs.toString()}`);
}

export type ManagedAgentChatDiffScope = "turn" | "branch" | "unstaged";

export async function fetchManagedAgentChatDiff(input: {
  sessionId: string;
  scope: ManagedAgentChatDiffScope;
  checkpointRef?: string;
  hideWhitespace?: boolean;
  personOnly?: boolean;
}): Promise<{
  scope: ManagedAgentChatDiffScope;
  changes: readonly ManagedAgentChatChange[];
  truncated?: boolean;
  fallbackNote?: string | null;
  source: "live";
}> {
  const qs = new URLSearchParams({
    sessionId: input.sessionId,
    diffScope: input.scope,
  });
  if (input.checkpointRef) qs.set("checkpointRef", input.checkpointRef);
  if (input.hideWhitespace) qs.set("hideWhitespace", "1");
  if (input.personOnly) qs.set("personOnly", "1");
  return getJson(`/api/managed/agent-chat?${qs.toString()}`);
}

export async function fetchManagedAgentChatRepositories(): Promise<{
  repositories: readonly ManagedAgentChatRepository[];
  source: "live";
}> {
  return getJson("/api/managed/agent-chat?listRepos=1");
}

export async function registerManagedAgentChatAcpAgent(input: {
  name: string;
  command: string;
}): Promise<{
  agent: { id: string; name: string; command: string };
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "register_acp_agent",
      acpAgentName: input.name,
      acpLaunchCommand: input.command,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    agent?: { id: string; name: string; command: string };
    error?: string;
  };
  if (!res.ok || !body.agent) {
    throw new Error(body.error || `Register ACP agent failed (${res.status})`);
  }
  return { agent: body.agent, source: "live" };
}

export type ManagedAgentChatAutomation = {
  readonly id: string;
  readonly kind: "schedule" | "webhook";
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

export type ManagedAgentChatAutomationTrigger = {
  readonly id: string;
  readonly automationId: string;
  readonly source: "schedule" | "webhook";
  readonly at: string;
  readonly sessionId: string | null;
  readonly status: "started" | "blocked" | "failed";
  readonly reason: string | null;
};

export async function fetchManagedAgentChatAutomations(): Promise<{
  automations: readonly ManagedAgentChatAutomation[];
  triggers: readonly ManagedAgentChatAutomationTrigger[];
  source: "live";
  scheduler: "in-process";
}> {
  return getJson("/api/managed/agent-chat/automations");
}

export async function createManagedAgentChatAutomation(input: {
  kind: "schedule" | "webhook";
  name?: string;
  repositoryId: string;
  providerId: string;
  modelId: string;
  prompt: string;
  intervalMs?: number;
}): Promise<{ automation: ManagedAgentChatAutomation; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat/automations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    automation?: ManagedAgentChatAutomation;
    error?: string;
  };
  if (!res.ok || !body.automation) {
    throw new Error(body.error || `Create automation failed (${res.status})`);
  }
  return { automation: body.automation, source: "live" };
}

export async function addManagedAgentChatRepository(input: {
  fullName: string;
  defaultRef?: string;
}): Promise<{
  repository: {
    id: string;
    fullName: string;
    defaultRef: string;
    baseState: { status: string };
  };
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "add_repository",
      fullName: input.fullName,
      defaultRef: input.defaultRef,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    repository?: {
      id: string;
      fullName: string;
      defaultRef: string;
      baseState: { status: string };
    };
    error?: string;
  };
  if (!res.ok || !body.repository) {
    throw new Error(body.error || `Add repository failed (${res.status})`);
  }
  return { repository: body.repository, source: "live" };
}

export async function sendManagedAgentChat(input: {
  prompt: string;
  sessionId?: string;
  providerId: string;
  modelId: string;
  changeAgent?: boolean;
  /** fullName + ref only — server derives cloneUrl (never send a clone URL). */
  repository?: { fullName: string; ref?: string } | null;
  /** ADR 0023: prefer a registered repository id. */
  repositoryId?: string | null;
  runnerId?: string | null;
  projectId?: string | null;
  memoryEnabled?: boolean;
  attachedNotePaths?: readonly string[];
}): Promise<{
  session: ManagedAgentChatSession;
  source: "live";
  browserComplete: {
    url: string;
    model: string;
    messages: readonly { role: "user" | "assistant"; content: string }[];
  } | null;
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    source?: "live";
    error?: string;
    browserComplete?: {
      url: string;
      model: string;
      messages: readonly { role: "user" | "assistant"; content: string }[];
    } | null;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Send failed (${res.status})`);
  }
  return {
    session: body.session,
    source: "live",
    browserComplete: body.browserComplete ?? null,
  };
}

export async function setManagedAgentChatMemoryEnabled(input: {
  sessionId: string;
  memoryEnabled: boolean;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "set_memory_enabled",
      sessionId: input.sessionId,
      memoryEnabled: input.memoryEnabled,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Could not update memory setting (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function saveManagedAgentChatToMemory(input: {
  sessionId: string;
  title: string;
  content: string;
  visibility?: "private" | "org";
}): Promise<{
  ok: true;
  path: string;
  title: string;
  visibility: "private" | "org";
  localOnly: boolean;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "save_to_memory",
      sessionId: input.sessionId,
      title: input.title,
      content: input.content,
      visibility: input.visibility ?? "private",
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    path?: string;
    title?: string;
    visibility?: "private" | "org";
    localOnly?: boolean;
    error?: string;
  };
  if (!res.ok || !body.ok || !body.path) {
    throw new Error(body.error || `Could not save note to memory (${res.status})`);
  }
  return {
    ok: true,
    path: body.path,
    title: body.title ?? input.title,
    visibility: body.visibility === "org" ? "org" : "private",
    localOnly: body.localOnly === true,
    source: "live",
  };
}

export async function claimManagedAgentChatLocalComplete(input: {
  sessionId: string;
  claimId: string;
}): Promise<{
  browserComplete: {
    url: string;
    model: string;
    messages: readonly { role: "user" | "assistant"; content: string }[];
  } | null;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "claim_local_complete", ...input }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    browserComplete?: {
      url: string;
      model: string;
      messages: readonly { role: "user" | "assistant"; content: string }[];
    } | null;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(body.error || `Could not claim the local turn (${res.status})`);
  }
  return { browserComplete: body.browserComplete ?? null, source: "live" };
}

export async function recordManagedAgentChatLocalReply(input: {
  sessionId: string;
  reply: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "record_local_reply", ...input }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Could not record the local reply (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function recordManagedAgentChatLocalFailure(input: {
  sessionId: string;
  reason: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "record_local_failure", ...input }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Could not record the local failure (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export type ManagedAgentChatRevertPreviewFile = {
  readonly path: string;
  readonly action: "restore" | "delete";
};

export type ManagedAgentChatRevertPreview = {
  readonly checkpointId: string;
  readonly files: readonly ManagedAgentChatRevertPreviewFile[];
  readonly truncated: boolean;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly warning: string | null;
};

export async function previewRevertManagedAgentChatTurn(input: {
  sessionId: string;
  checkpointRef: string;
}): Promise<{
  preview: ManagedAgentChatRevertPreview;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "preview_revert_turn", ...input }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    preview?: ManagedAgentChatRevertPreview;
    error?: string;
  };
  if (!res.ok || !body.preview) {
    throw new Error(body.error || `Could not preview rewind (${res.status})`);
  }
  return { preview: body.preview, source: "live" };
}

export async function revertManagedAgentChatTurn(input: {
  sessionId: string;
  checkpointRef: string;
}): Promise<{
  session: ManagedAgentChatSession;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "revert_turn", ...input }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Revert failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function stopManagedAgentChat(sessionId: string): Promise<{
  session: ManagedAgentChatSession;
  source: "live";
}> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "stop_turn", sessionId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Stop failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

async function webauthnAgentChatAllowAssertion(input: {
  permissionId: string;
}): Promise<{ method: "webauthn"; response: unknown }> {
  const challengeRes = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "approve_challenge",
      permissionId: input.permissionId,
    }),
  });
  const challenged = (await challengeRes.json().catch(() => ({}))) as {
    options?: Record<string, unknown>;
    error?: string;
  };
  if (!challengeRes.ok || !challenged.options) {
    throw new Error(challenged.error || `Passkey challenge failed (${challengeRes.status})`);
  }
  if (typeof window === "undefined" || !window.PublicKeyCredential) {
    throw new Error("WebAuthn is not available in this browser");
  }
  const { startAuthentication } = await import("@simplewebauthn/browser");
  const response = await startAuthentication({
    optionsJSON: challenged.options as unknown as Parameters<
      typeof startAuthentication
    >[0]["optionsJSON"],
  });
  return { method: "webauthn", response };
}

export async function decideManagedAgentPermission(input: {
  permissionId: string;
  decision: "allow-once" | "reject-once";
  prompt?: string;
  argumentDigest?: string | null;
  argumentsJson?: string | null;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const { isHighTierAgentChatPermission } = await import("@/lib/managed/agent-chat-high-tier");
  let approvalProof: { method: "webauthn"; response: unknown } | undefined;
  if (
    input.decision === "allow-once" &&
    isHighTierAgentChatPermission({
      prompt: input.prompt ?? "",
      argumentsJson: input.argumentsJson,
    })
  ) {
    approvalProof = await webauthnAgentChatAllowAssertion({
      permissionId: input.permissionId,
    });
  }

  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "decide_permission",
      permissionId: input.permissionId,
      decision: input.decision,
      argumentDigest: input.argumentDigest,
      approvalProof,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Decision failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function requestManagedAgentChatPullRequest(input: {
  sessionId: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "open_pull_request", sessionId: input.sessionId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Open pull request failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function watchManagedAgentChatPullRequest(input: {
  sessionId: string;
}): Promise<{ session: ManagedAgentChatSession; source: "live" }> {
  const res = await fetch("/api/managed/agent-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "watch_pull_request", sessionId: input.sessionId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    session?: ManagedAgentChatSession;
    error?: string;
  };
  if (!res.ok || !body.session) {
    throw new Error(body.error || `Watch pull request failed (${res.status})`);
  }
  return { session: body.session, source: "live" };
}

export async function fetchManagedSkills(): Promise<
  ManagedSkillsBundle & { source: "live" | "fixture" }
> {
  return getJson("/api/managed/skills");
}

export async function fetchManagedTeam(): Promise<{
  people: ManagedTeamPerson[];
  groups: ManagedTeamGroup[];
  roles: ManagedTeamRole[];
  approvers: ManagedTeamApprover[];
  seats?: {
    used: number;
    pendingInvites: number;
    limit: number | null;
    planName: string;
    unlimited: boolean;
  };
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/team");
}

export async function fetchManagedGateway(): Promise<
  ManagedGatewayBundle & { source: "live" | "fixture" }
> {
  return getJson("/api/managed/gateway");
}

export async function fetchManagedOnboardingChecklist(): Promise<{
  checklist: OnboardingChecklistState;
}> {
  return getJson("/api/managed/onboarding");
}

export async function setManagedOnboardingChecklistDismissed(
  dismissed: boolean
): Promise<{ ok: true; dismissed: boolean }> {
  const res = await fetch("/api/managed/onboarding", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: dismissed ? "dismiss" : "reopen" }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    dismissed?: boolean;
    error?: string;
  };
  if (!res.ok || !body.ok) {
    throw new Error(body.error || `Could not update checklist (${res.status})`);
  }
  return { ok: true, dismissed: body.dismissed === true };
}

export async function fetchManagedAutomations(): Promise<
  ManagedAutomationsBundle & { source: "live" | "fixture" }
> {
  return getJson("/api/managed/automations");
}

export type ManagedAuditApiEntry = {
  id: string;
  time: string;
  /** Full date and time. Absent for sample data. */
  writtenAt?: string;
  actor: string;
  action: string;
  outcome: string;
  tone: "ok" | "warn" | "danger" | "neutral";
};

export type ManagedAuditApiIncident = {
  entryId: string;
  incidentId: string;
  foundAt: string;
  summary: string;
  explanation: string;
  paymentNote: string;
};

export type ManagedAuditApiChain = {
  status: "verified" | "failed" | "unverified";
  verifiedAt: string | null;
  entries: number;
  latestRoot: string | null;
  detail?: string;
  failedAtSeq?: number;
};

export async function fetchManagedAudit(): Promise<{
  entries: ManagedAuditApiEntry[];
  incident: ManagedAuditApiIncident | null;
  chain: ManagedAuditApiChain;
  source: "live" | "fixture";
  /** Older tool calls that only the export has. */
  olderToolEntries?: number;
}> {
  return getJson("/api/managed/audit");
}

/** Explicit Verify chain now — stamps a fresh `verifiedAt` from a real check. */
export async function verifyManagedAuditChainNow(): Promise<{
  chain: ManagedAuditApiChain;
  source: "live" | "fixture";
}> {
  const res = await fetch("/api/managed/audit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "verify_chain" }),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as {
    chain?: ManagedAuditApiChain;
    source?: "live" | "fixture";
    error?: string;
    code?: string;
    retryAfterSec?: number;
  };
  if (!res.ok || !body.chain) {
    if (res.status === 429) {
      const retry = body.retryAfterSec ? ` Try again in ${body.retryAfterSec}s.` : "";
      throw new Error((body.error || "Too many verification requests.") + retry);
    }
    throw new Error(body.error || `Verify chain failed (${res.status})`);
  }
  return { chain: body.chain, source: body.source ?? "live" };
}

export type SecretsManagerStatus = {
  configured: boolean;
  mode: "connect" | "service_account" | null;
  endpoint: string | null;
  tokenLastFour: string | null;
  modelProperties: Record<string, boolean>;
};

export type SecretsManagerTitleRow = { id: string; title: string };
export type SecretsManagerFieldRow = { id: string; label: string };

async function postSecretsManager<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch("/api/managed/secrets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(json.error || `Secrets manager request failed (${res.status})`);
  }
  return json;
}

export async function fetchManagedSecretsStatus(): Promise<SecretsManagerStatus> {
  return getJson("/api/managed/secrets");
}

export async function configureManagedSecretsManager(input: {
  mode: "connect" | "service_account";
  endpoint: string;
  token: string;
}): Promise<SecretsManagerStatus> {
  return postSecretsManager({ action: "configure", ...input });
}

export async function disconnectManagedSecretsManager(): Promise<SecretsManagerStatus> {
  return postSecretsManager({ action: "disconnect" });
}

export async function listManagedSecretsVaults(): Promise<SecretsManagerTitleRow[]> {
  const res = await postSecretsManager<{ vaults: SecretsManagerTitleRow[] }>({
    action: "list_vaults",
  });
  return Array.isArray(res.vaults) ? res.vaults : [];
}

export async function listManagedSecretsItems(vaultId: string): Promise<SecretsManagerTitleRow[]> {
  const res = await postSecretsManager<{ items: SecretsManagerTitleRow[] }>({
    action: "list_items",
    vaultId,
  });
  return Array.isArray(res.items) ? res.items : [];
}

export async function listManagedSecretsFields(input: {
  vaultId: string;
  itemId: string;
}): Promise<SecretsManagerFieldRow[]> {
  const res = await postSecretsManager<{ fields: SecretsManagerFieldRow[] }>({
    action: "list_fields",
    ...input,
  });
  return Array.isArray(res.fields) ? res.fields : [];
}

export async function importManagedSecretsField(input: {
  vaultId: string;
  itemId: string;
  fieldId: string;
  vaultProperty: string;
}): Promise<{ imported: true; vaultProperty: string; configured: true }> {
  return postSecretsManager({ action: "import", ...input });
}

export async function fetchManagedSettings(): Promise<
  ManagedSettingsBundle & { source: "live" | "fixture" }
> {
  return getJson("/api/managed/settings");
}

export async function saveManagedSettings(input: {
  name?: string;
  timeZone?: string;
  securityContact?: string;
  agentChatRequireOrgVaultCredentials?: boolean;
  auditLogRetentionDays?: number | null;
}): Promise<{ ok?: boolean; source?: string }> {
  const res = await fetch("/api/managed/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    source?: string;
  };
  if (!res.ok) {
    throw new Error(body.error || `Save settings failed (${res.status})`);
  }
  return body;
}

export async function saveManagedUsageLimits(input: {
  monthBudget?: number;
}): Promise<{ ok: true; source: string }> {
  const res = await fetch("/api/managed/usage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "save_limits", monthBudget: input.monthBudget }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    source?: string;
    error?: string;
  };
  if (!res.ok || !body.ok) {
    throw new Error(body.error || `Save limits failed (${res.status})`);
  }
  return { ok: true, source: body.source ?? "live" };
}

export async function inviteManagedTeamPerson(input: {
  email: string;
  name?: string;
  role?: string;
  sendEmail?: boolean;
}): Promise<{ person: unknown; source: string; acceptUrl?: string; emailDryRun?: boolean }> {
  const res = await fetch("/api/managed/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    person?: unknown;
    source?: string;
    acceptUrl?: string;
    emailDryRun?: boolean;
    error?: string;
    detail?: string;
  };
  if (!res.ok || !body.person) {
    throw new Error(body.detail || body.error || `Invite failed (${res.status})`);
  }
  return {
    person: body.person,
    source: body.source ?? "fixture",
    acceptUrl: body.acceptUrl,
    emailDryRun: body.emailDryRun,
  };
}

export async function revokeManagedTeamInvite(inviteId: string): Promise<void> {
  const res = await fetch("/api/managed/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "revoke", inviteId }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
  if (!res.ok) {
    throw new Error(body.detail || body.error || `Revoke failed (${res.status})`);
  }
}

export async function changeManagedTeamMemberRole(input: {
  memberTenantId: string;
  role: string;
}): Promise<{ memberTenantId: string; role: string; identitySync: "ok" | "failed" }> {
  const res = await fetch("/api/managed/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "change_role",
      memberTenantId: input.memberTenantId,
      role: input.role,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    memberTenantId?: string;
    role?: string;
    identitySync?: string;
    error?: string;
    detail?: string;
  };
  if (!res.ok || !body.ok || !body.memberTenantId || !body.role) {
    throw new Error(body.detail || body.error || `Change role failed (${res.status})`);
  }
  return {
    memberTenantId: body.memberTenantId,
    role: body.role,
    identitySync: body.identitySync === "failed" ? "failed" : "ok",
  };
}

export async function removeManagedTeamMember(input: {
  memberTenantId: string;
  privateItems?: "delete" | "transfer";
  transferToUserId?: string;
}): Promise<{ memberTenantId: string; revokedKeyIds: string[]; endedSessions: number }> {
  const res = await fetch("/api/managed/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "remove",
      memberTenantId: input.memberTenantId,
      privateItems: input.privateItems,
      transferToUserId: input.transferToUserId,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    memberTenantId?: string;
    revokedKeyIds?: string[];
    endedSessions?: number;
    error?: string;
    detail?: string;
  };
  if (!res.ok || !body.ok || !body.memberTenantId) {
    throw new Error(body.detail || body.error || `Remove member failed (${res.status})`);
  }
  return {
    memberTenantId: body.memberTenantId,
    revokedKeyIds: body.revokedKeyIds ?? [],
    endedSessions: body.endedSessions ?? 0,
  };
}

export async function acceptManagedTeamInvite(input: {
  token: string;
  inviteId?: string;
}): Promise<{ orgId: string; role: string; email: string }> {
  const res = await fetch("/api/managed/team/accept", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: input.token,
      inviteId: input.inviteId,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    orgId?: string;
    role?: string;
    email?: string;
    error?: string;
    detail?: string;
  };
  if (!res.ok || !body.ok || !body.orgId || !body.role || !body.email) {
    throw new Error(body.detail || body.error || `Accept failed (${res.status})`);
  }
  return { orgId: body.orgId, role: body.role, email: body.email };
}

export async function signOutManagedConsole(): Promise<void> {
  await fetch("/api/auth/logout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
  window.location.assign("/login");
}

export async function fetchManagedSecurityKeys(): Promise<{
  keys: { id: string; label: string; canApprove: boolean; enrolledAt: string }[];
  wording?: string;
}> {
  return getJson("/api/managed/security-keys");
}

export async function enrollManagedSecurityKey(label?: string): Promise<{
  ok: true;
  key: { id: string; label: string; canApprove: boolean; enrolledAt: string };
}> {
  if (typeof window === "undefined" || !window.PublicKeyCredential) {
    throw new Error("WebAuthn is not available in this browser");
  }
  const { startAuthentication, startRegistration } = await import("@simplewebauthn/browser");

  let gateResponse: unknown | undefined;
  const gateRes = await fetch("/api/managed/security-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "enroll_gate_challenge" }),
  });
  if (gateRes.ok) {
    const gated = (await gateRes.json()) as { options?: Record<string, unknown> };
    if (gated.options) {
      gateResponse = await startAuthentication({
        optionsJSON: gated.options as unknown as Parameters<
          typeof startAuthentication
        >[0]["optionsJSON"],
      });
    }
  }

  const challengeRes = await fetch("/api/managed/security-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "enroll_challenge",
      gateResponse,
    }),
  });
  const challenged = (await challengeRes.json().catch(() => ({}))) as {
    options?: Record<string, unknown>;
    error?: string;
  };
  if (!challengeRes.ok || !challenged.options) {
    throw new Error(challenged.error || `Enroll challenge failed (${challengeRes.status})`);
  }

  const response = await startRegistration({
    optionsJSON: challenged.options as unknown as Parameters<
      typeof startRegistration
    >[0]["optionsJSON"],
  });

  const verifyRes = await fetch("/api/managed/security-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "enroll_verify",
      response,
      label: label?.trim() || undefined,
    }),
  });
  const verified = (await verifyRes.json().catch(() => ({}))) as {
    ok?: true;
    key?: { id: string; label: string; canApprove: boolean; enrolledAt: string };
    error?: string;
  };
  if (!verifyRes.ok || !verified.ok || !verified.key) {
    throw new Error(verified.error || `Enroll verify failed (${verifyRes.status})`);
  }
  return { ok: true, key: verified.key };
}

export async function fetchManagedReview(): Promise<{
  items: ReviewItem[];
  blocks: ReviewBlock[];
  policies: ApprovalPolicyRow[];
  source: "live" | "fixture";
}> {
  return getJson("/api/managed/review");
}

async function webauthnApproveAssertion(input: {
  id: string;
  kind: "change" | "source";
  decision: "approve" | "retry_with_key";
}): Promise<{ method: "webauthn"; response: unknown }> {
  const challengeRes = await fetch("/api/managed/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, action: "approve_challenge" }),
  });
  const challenged = (await challengeRes.json().catch(() => ({}))) as {
    options?: Record<string, unknown>;
    error?: string;
  };
  if (!challengeRes.ok || !challenged.options) {
    throw new Error(challenged.error || `Passkey challenge failed (${challengeRes.status})`);
  }
  if (typeof window === "undefined" || !window.PublicKeyCredential) {
    throw new Error("WebAuthn is not available in this browser");
  }
  const { startAuthentication } = await import("@simplewebauthn/browser");
  const response = await startAuthentication({
    optionsJSON: challenged.options as unknown as Parameters<
      typeof startAuthentication
    >[0]["optionsJSON"],
  });
  return { method: "webauthn", response };
}

/** `decline` is "Deny once". */
export type ManagedReviewDecision =
  | "approve"
  | "decline"
  | "decline_block"
  | "unblock"
  | "mark_applied"
  | "mark_not_applied"
  | "retry_with_key";

export async function decideManagedReview(input: {
  id: string;
  kind: "change" | "source";
  decision: ManagedReviewDecision;
}): Promise<{ ok: true; id: string; status: string }> {
  let approvalProof: { method: "webauthn"; response: unknown } | undefined;
  if (input.decision === "approve" || input.decision === "retry_with_key") {
    approvalProof = await webauthnApproveAssertion({
      id: input.id,
      kind: input.kind,
      decision: input.decision,
    });
  }

  const res = await fetch("/api/managed/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, approvalProof }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    id?: string;
    status?: string;
    error?: string;
  };
  if (!res.ok || !body.ok || !body.id || !body.status) {
    throw new Error(body.error || `Decision failed (${res.status})`);
  }
  return { ok: true, id: body.id, status: body.status };
}

export type ManagedLocalInferenceState = {
  httpsUrl: string | null;
  nodeName: string | null;
  certTier: "own-domain" | "internal-acme" | "airgap" | null;
  registeredAt: string | null;
  removedAt?: string | null;
  lastVerify: {
    status: "ok" | "failed";
    at: string;
    detail: string;
    reporter?: "desktop" | "phone";
    attestation?: true;
  } | null;
  phoneVerify?: {
    status: "ok" | "failed";
    at: string;
    detail: string;
    reporter?: "desktop" | "phone";
    attestation?: true;
  } | null;
  devices?: Array<{
    role: "workstation" | "phone";
    nodeName: string;
    nodeReachable: boolean | null;
    endpointAnswering: boolean | null;
    modelLoaded: boolean | null;
    checkedAt: string;
  }>;
  pairingLinkUrl?: string;
  pairingLinkExpiresAt?: string;
  pairingSvg?: string;
  pairingExpiresAt?: string;
  pairingRotateAfterMs?: number;
  meshLoginServer?: string | null;
  pairedMeshLoginServer?: string | null;
  pairedHttpsUrl?: string;
  pairedNodeName?: string;
  pairedControlPlane?: "headscale" | "tailscale" | null;
  meshControlPlane: "headscale" | "tailscale" | null;
  detect: {
    source: "console-host" | "browser-reported";
    at: string;
    memoryBytes: number | null;
    cpuCount: number | null;
    platform: string | null;
    gpuModel: string | null;
    webgpu: boolean | null;
  } | null;
  installCommand: string | null;
  selectedModel: string | null;
  memoryFloorGb: number | null;
  stepsCompleted: string[];
  hostProbeAvailable?: boolean;
  telemetryEnabled?: boolean;
  hostedConsoleCannotPollTailnet?: true;
  hostedExecutionBlocked?: boolean;
  hardwareProbeCommand?: string | null;
  meshJoinCommand?: string | null;
  meshDetail?: string;
};

async function postLocalInference(
  body: Record<string, unknown>
): Promise<ManagedLocalInferenceState> {
  const res = await fetch("/api/managed/local-inference", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as ManagedLocalInferenceState & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || `Local inference request failed (${res.status})`);
  }
  return json;
}

export async function fetchManagedLocalInference(): Promise<ManagedLocalInferenceState> {
  return getJson("/api/managed/local-inference");
}

export async function detectManagedLocalInference(browserReport?: {
  memoryBytes?: number | null;
  cpuCount?: number | null;
  platform?: string | null;
  gpuModel?: string | null;
  webgpu?: boolean | null;
}): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "detect", browserReport });
}

export async function installManagedLocalInference(
  consoleOrigin: string
): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "install", consoleOrigin });
}

export async function meshManagedLocalInference(input: {
  authKey?: string;
  controlPlane: "headscale" | "tailscale";
  certTier: "own-domain" | "internal-acme" | "airgap";
  loginServer?: string;
}): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "mesh", ...input });
}

export async function registerManagedLocalInference(input: {
  httpsUrl: string;
  nodeName?: string;
}): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "register", ...input });
}

export async function removeManagedLocalInference(): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "remove" });
}

export async function verifyManagedLocalInference(report: {
  healthOk: boolean;
  healthStatus: number | null;
  completionOk: boolean;
  completionChars: number;
  completionTimedOut: boolean;
  browserError: string | null;
  mixedContent: boolean;
  corsBlocked: boolean;
  endpointIsHttp: boolean;
  pageIsHttps: boolean;
  reporter?: "desktop" | "phone";
  tlsOrDnsFailed?: boolean;
}): Promise<{
  advanced: boolean;
  stored: ManagedLocalInferenceState;
  diagnosis: { step: string; remedy: string; detail: string } | null;
}> {
  const res = await fetch("/api/managed/local-inference", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "verify", ...report }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    advanced?: boolean;
    stored?: ManagedLocalInferenceState;
    diagnosis?: { step: string; remedy: string; detail: string } | null;
    error?: string;
  };
  if (!res.ok || typeof json.advanced !== "boolean" || !json.stored) {
    throw new Error(json.error || `Verify report failed (${res.status})`);
  }
  return {
    advanced: json.advanced,
    stored: json.stored,
    diagnosis: json.diagnosis ?? null,
  };
}

export async function pwaManagedLocalInference(): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "pwa" });
}

export async function issueManagedLocalInferencePairing(
  consoleOrigin: string,
  channel: "qr" | "link" = "qr"
): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "issuePairing", consoleOrigin, channel });
}

export async function consumeManagedLocalInferencePairing(
  token: string
): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "consumePairing", token });
}

export async function reportManagedLocalInferenceDevice(input: {
  role: "workstation" | "phone";
  nodeName: string;
  nodeReachable: boolean | null;
  endpointAnswering: boolean | null;
  modelLoaded: boolean | null;
}): Promise<ManagedLocalInferenceState> {
  return postLocalInference({ action: "reportDevice", ...input });
}

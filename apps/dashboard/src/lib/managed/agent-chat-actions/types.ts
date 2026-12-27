import type { ApprovalProofInput } from "@/lib/api-auth";
import type { requireManagedOrgSession } from "@/lib/api-auth";

export type AgentChatPostBody = {
  action?: string;
  prompt?: string;
  reply?: string;
  reason?: string;
  claimId?: string;
  sessionId?: string;
  providerId?: string;
  modelId?: string;
  permissionId?: string;
  decision?: "allow-once" | "reject-once";
  changeAgent?: boolean;
  argumentDigest?: string | null;
  approvalProof?: ApprovalProofInput;
  checkpointRef?: string;
  /** ADR 0021: fullName + ref only — never accept client cloneUrl (token/file SSRF). */
  repository?: { fullName?: string; ref?: string } | null;
  /** ADR 0023: registered repository id. */
  repositoryId?: string | null;
  fullName?: string;
  defaultRef?: string;
  title?: string;
  branch?: string;
  base?: string;
  body?: string;
  setupCommand?: string | null;
  checkCommand?: string | null;
  includePaths?: unknown;
  startCommand?: string | null;
  mcpServers?: unknown;
  skillPaths?: unknown;
  skillAllowlist?: unknown;
  command?: string;
  kind?: "setup" | "check" | "shell";
  path?: string;
  content?: string;
  /** Optimistic concurrency hash from when the file was opened (T42). */
  ifMatchContentHash?: string;
  /** SHA-256 hash of the pending local git config snapshot shown to the thread owner (T11). */
  expectedConfigHash?: string;
  previewUrl?: string;
  browserAction?: string;
  target?: "browser" | "dev_server" | "all";
  expectedCommandHash?: string;
  url?: string;
  port?: number;
  input?: Record<string, unknown>;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  frameWidth?: number;
  frameHeight?: number;
  runnerLabel?: string;
  runnerUrl?: string;
  runnerId?: string;
  projectId?: string;
  handoff?: boolean;
  data?: string;
  cols?: number;
  rows?: number;
  afterSeq?: number;
  acpAgentName?: string;
  acpLaunchCommand?: string;
  expiresAt?: string;
  ttlHours?: number;
  linkId?: string;
  memoryEnabled?: boolean;
  visibility?: "private" | "org";
  /** T16: vault note paths of documents attached in the composer. */
  attachedNotePaths?: readonly string[];
};

export type AgentChatOrgAuth = Extract<
  Awaited<ReturnType<typeof requireManagedOrgSession>>,
  { ok: true }
>;

export type AgentChatActionContext = {
  readonly req: Request;
  readonly auth: AgentChatOrgAuth;
  readonly body: AgentChatPostBody;
};

export type AgentChatActionHandler = (ctx: AgentChatActionContext) => Promise<Response>;

/**
 * Console ↔ runner session protocol (Track D1).
 *
 * One typed event stream the Cloud console and an external runner share.
 * Effect Schema is the source of truth; JSON Schema is generated into
 * `schemas/console-runner-session.protocol.v1.json` for non-TS consumers.
 *
 * This is *not* Agent Client Protocol (ACP). ACP is runner ↔ coding agent.
 * This envelope is console ↔ runner so the console never rebuilds process
 * supervision, worktrees, or terminals (ADR 0020 / next-tracks Track D).
 */
import { Effect, Schema } from "effect";

export const CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION = 1 as const;

/** T42 Files control limits shared by console and runner. */
export const RUNNER_CONTROL_MAX_FILES = 200;
export const RUNNER_CONTROL_FILE_MAX_BYTES = 200_000;
export const RUNNER_CONTROL_FILE_MAX_CHARS = 200_000;
export const RUNNER_CONTROL_ENVELOPE_MAX_BYTES = 256 * 1024;
export const RUNNER_CONTROL_ERROR_MAX_CHARS = 500;
export const RUNNER_CONTROL_WAIT_TIMEOUT_MS = 90_000;

/** T42 Terminal limits and cadence shared by console and runner. */
export const RUNNER_TERMINAL_INPUT_MAX_BYTES = 16 * 1024;
export const RUNNER_TERMINAL_OUTPUT_MAX_BYTES = 64 * 1024;
export const RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS = 256_000;
export const RUNNER_TERMINAL_COLS_MIN = 2;
export const RUNNER_TERMINAL_COLS_MAX = 400;
export const RUNNER_TERMINAL_ROWS_MIN = 2;
export const RUNNER_TERMINAL_ROWS_MAX = 400;
export const RUNNER_TERMINAL_FLUSH_MS = 50;
export const RUNNER_TERMINAL_POLL_INTERVAL_MS = 50;
export const RUNNER_TERMINAL_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** T42d Preview browser limits and cadence shared by console and runner. */
export const RUNNER_PREVIEW_MAX_FPS = 5;
export const RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS = Math.ceil(1000 / RUNNER_PREVIEW_MAX_FPS);
export const RUNNER_PREVIEW_FRAME_MAX_BYTES = 256 * 1024;
/** Raw JPEG byte cap so base64 + JSON envelope stays strictly <= 256 KiB (`RUNNER_EVENT_MAX_BYTES`). */
export const RUNNER_PREVIEW_FRAME_ENVELOPE_RAW_MAX_BYTES = 180 * 1024;
export const RUNNER_PREVIEW_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** Pause screenshot capture on the runner if no console viewer requested frames for 10 seconds. */
export const RUNNER_PREVIEW_WATCHER_PAUSE_MS = 10_000;
export const RUNNER_PREVIEW_VIEWPORT_WIDTH_MIN = 320;
export const RUNNER_PREVIEW_VIEWPORT_WIDTH_MAX = 1920;
export const RUNNER_PREVIEW_VIEWPORT_HEIGHT_MIN = 240;
export const RUNNER_PREVIEW_VIEWPORT_HEIGHT_MAX = 1200;
export const RUNNER_PREVIEW_TYPE_MAX_CHARS = 4096;
export const RUNNER_PREVIEW_KEY_MAX_CHARS = 64;
export const RUNNER_PREVIEW_URL_MAX_CHARS = 2048;
export const RUNNER_PREVIEW_TITLE_MAX_CHARS = 200;
export const RUNNER_PREVIEW_CAPTURE_HTML_MAX_CHARS = 20_000;
export const RUNNER_PREVIEW_CAPTURE_CSS_MAX_CHARS = 8_000;
export const RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS = 180_000;

export const ConsoleRunnerSessionStatusSchema = Schema.Literals([
  "working",
  "waiting_approval",
  "blocked",
  "done",
  "idle",
]);
export type ConsoleRunnerSessionStatus = typeof ConsoleRunnerSessionStatusSchema.Type;

export const PermissionOutcomeSchema = Schema.Literals([
  "allow-once",
  "allow-always",
  "reject-once",
]);
export type PermissionOutcome = typeof PermissionOutcomeSchema.Type;

export const RunnerKindSchema = Schema.Literals(["remote", "local_fallback"]);
export type RunnerKind = typeof RunnerKindSchema.Type;

export const ActivityKindSchema = Schema.Literals(["thought", "tool", "status", "reply"]);
export type ActivityKind = typeof ActivityKindSchema.Type;

export const MessageRoleSchema = Schema.Literals(["operator", "agent", "system"]);
export type MessageRole = typeof MessageRoleSchema.Type;

export const ChangeStatusSchema = Schema.Literals(["added", "removed", "changed"]);
export type ChangeStatus = typeof ChangeStatusSchema.Type;

export const PolicyOutcomeSchema = Schema.Literals(["allowed", "parked", "blocked"]);
export type PolicyOutcome = typeof PolicyOutcomeSchema.Type;

export const PolicyDecisionSchema = Schema.Struct({
  outcome: PolicyOutcomeSchema,
  ruleId: Schema.NullOr(Schema.String),
});
export type PolicyDecision = typeof PolicyDecisionSchema.Type;

export const HighTierProofSchema = Schema.Struct({
  kind: Schema.Literal("passkey_challenge"),
  challengeId: Schema.String,
  assertionId: Schema.NullOr(Schema.String),
});
export type HighTierProof = typeof HighTierProofSchema.Type;

/** ADR 0021 — repository the runner (or local fallback) should check out. */
export const SessionRepositorySchema = Schema.Struct({
  fullName: Schema.String,
  cloneUrl: Schema.String,
  ref: Schema.String,
});
export type SessionRepository = typeof SessionRepositorySchema.Type;

/** ACP mcpServers entry forwarded on session.start (L4 remote inject). */
export const SessionMcpServerSchema = Schema.Struct({
  name: Schema.String,
  url: Schema.optionalKey(Schema.String),
  transport: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  command: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SessionMcpServer = typeof SessionMcpServerSchema.Type;

/**
 * Opaque model-credential handle for remote runners (ADR 0022).
 * Never carries the secret value — only a ref the runner resolves.
 */
export const ModelSecretRefSchema = Schema.Struct({
  envKey: Schema.String,
  ref: Schema.String,
});
export type ModelSecretRef = typeof ModelSecretRefSchema.Type;

export const WorkspaceFilesListControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("workspace.files.list"),
  dir: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
});
export type WorkspaceFilesListControlCommand = {
  readonly kind: "workspace.files.list";
  readonly dir?: string;
  readonly query?: string;
};

export type WorkspaceFilesListResult = {
  readonly dir: string;
  readonly query: string;
  readonly directories: readonly string[];
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly totalSeen: number;
};

export const WorkspaceFileReadControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("workspace.file.read"),
  path: Schema.String,
});
export type WorkspaceFileReadControlCommand = {
  readonly kind: "workspace.file.read";
  readonly path: string;
};

export const WorkspaceFileWriteControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("workspace.file.write"),
  path: Schema.String,
  content: Schema.String,
  ifMatchContentHash: Schema.String,
});
export type WorkspaceFileWriteControlCommand = {
  readonly kind: "workspace.file.write";
  readonly path: string;
  readonly content: string;
  readonly ifMatchContentHash: string;
};

export const GitChangedSettingSchema = Schema.Struct({
  key: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
});
export type GitChangedSetting = {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
};

export const GitAcceptConfigControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("git.accept_config"),
  expectedConfigHash: Schema.String,
});
export type GitAcceptConfigControlCommand = {
  readonly kind: "git.accept_config";
  readonly expectedConfigHash: string;
};

export const CheckpointPreviewControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("checkpoint.preview"),
  checkpointId: Schema.String,
});
export type CheckpointPreviewControlCommand = {
  readonly kind: "checkpoint.preview";
  readonly checkpointId: string;
};

export const CheckpointRewindControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("checkpoint.rewind"),
  checkpointId: Schema.String,
});
export type CheckpointRewindControlCommand = {
  readonly kind: "checkpoint.rewind";
  readonly checkpointId: string;
};

export const WorkspaceDiffControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("workspace.diff"),
  scope: Schema.Literals(["turn", "uncommitted", "branch"]),
  checkpointId: Schema.optionalKey(Schema.String),
  hideWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type WorkspaceDiffControlCommand = {
  readonly kind: "workspace.diff";
  readonly scope: "turn" | "uncommitted" | "branch";
  readonly checkpointId?: string;
  readonly hideWhitespace?: boolean;
};

export const PullRequestPrepareControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("pull_request.prepare"),
  branch: Schema.String,
  commitMessage: Schema.String,
  baseBranch: Schema.optionalKey(Schema.String),
  expectedRepository: Schema.optionalKey(Schema.String),
});
export type PullRequestPrepareControlCommand = {
  readonly kind: "pull_request.prepare";
  readonly branch: string;
  readonly commitMessage: string;
  readonly baseBranch?: string;
  readonly expectedRepository?: string;
};

export const PullRequestPushControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("pull_request.push"),
  branch: Schema.String,
  commitHash: Schema.String,
  treeHash: Schema.String,
  baseBranch: Schema.optionalKey(Schema.String),
  expectedRepository: Schema.optionalKey(Schema.String),
  expectedFiles: Schema.Array(Schema.String),
  expectedSkippedSymlinks: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PullRequestPushControlCommand = {
  readonly kind: "pull_request.push";
  readonly branch: string;
  readonly commitHash: string;
  readonly treeHash: string;
  readonly baseBranch?: string;
  readonly expectedRepository?: string;
  readonly expectedFiles: readonly string[];
  readonly expectedSkippedSymlinks?: readonly string[];
};

export const TerminalOpenControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("terminal.open"),
  cols: Schema.optionalKey(Schema.Number),
  rows: Schema.optionalKey(Schema.Number),
});
export type TerminalOpenControlCommand = {
  readonly kind: "terminal.open";
  readonly cols?: number;
  readonly rows?: number;
};

export const TerminalInputControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("terminal.input"),
  data: Schema.String,
});
export type TerminalInputControlCommand = {
  readonly kind: "terminal.input";
  readonly data: string;
};

export const TerminalResizeControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("terminal.resize"),
  cols: Schema.Number,
  rows: Schema.Number,
});
export type TerminalResizeControlCommand = {
  readonly kind: "terminal.resize";
  readonly cols: number;
  readonly rows: number;
};

export const TerminalCloseControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("terminal.close"),
  reason: Schema.optionalKey(Schema.String),
});
export type TerminalCloseControlCommand = {
  readonly kind: "terminal.close";
  readonly reason?: string;
};

export type TerminalSnapshotResult = {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly scrollback: string;
  readonly seq: number;
};

export type TerminalInputResult = {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly alive: boolean;
  readonly seq: number;
};

export type TerminalCloseResult = {
  readonly closed: boolean;
  readonly ptyId: string | null;
};

export const PreviewBrowserClickInputSchema = Schema.Struct({
  kind: Schema.Literal("click"),
  x: Schema.Number,
  y: Schema.Number,
  frameWidth: Schema.Number,
  frameHeight: Schema.Number,
});

export const PreviewBrowserTypeInputSchema = Schema.Struct({
  kind: Schema.Literal("type"),
  text: Schema.String,
});

export const PreviewBrowserKeyInputSchema = Schema.Struct({
  kind: Schema.Literal("key"),
  key: Schema.String,
});

export const PreviewBrowserScrollInputSchema = Schema.Struct({
  kind: Schema.Literal("scroll"),
  deltaY: Schema.Number,
  x: Schema.optionalKey(Schema.Number),
  y: Schema.optionalKey(Schema.Number),
});

export const PreviewBrowserInputSchema = Schema.Union([
  PreviewBrowserClickInputSchema,
  PreviewBrowserTypeInputSchema,
  PreviewBrowserKeyInputSchema,
  PreviewBrowserScrollInputSchema,
]);
export type PreviewBrowserInput = typeof PreviewBrowserInputSchema.Type;

export const PreviewStatusControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.status"),
  requestFrame: Schema.optionalKey(Schema.Boolean),
});
export type PreviewStatusControlCommand = {
  readonly kind: "preview.status";
  readonly requestFrame?: boolean;
};

export const PreviewStartControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.start"),
  viewportWidth: Schema.optionalKey(Schema.Number),
  viewportHeight: Schema.optionalKey(Schema.Number),
});
export type PreviewStartControlCommand = {
  readonly kind: "preview.start";
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
};

export const PreviewDevServerStartControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.dev_server.start"),
  command: Schema.String,
  expectedCommandHash: Schema.optionalKey(Schema.String),
});
export type PreviewDevServerStartControlCommand = {
  readonly kind: "preview.dev_server.start";
  readonly command: string;
  readonly expectedCommandHash?: string;
};

export const PreviewNavigateControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.navigate"),
  url: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Number),
});
export type PreviewNavigateControlCommand = {
  readonly kind: "preview.navigate";
  readonly url?: string;
  readonly port?: number;
};

export const PreviewInputControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.input"),
  input: PreviewBrowserInputSchema,
});
export type PreviewInputControlCommand = {
  readonly kind: "preview.input";
  readonly input: PreviewBrowserInput;
};

export const PreviewResizeControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.resize"),
  width: Schema.Number,
  height: Schema.Number,
});
export type PreviewResizeControlCommand = {
  readonly kind: "preview.resize";
  readonly width: number;
  readonly height: number;
};

export const PreviewCaptureControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.capture"),
  x: Schema.optionalKey(Schema.Number),
  y: Schema.optionalKey(Schema.Number),
  frameWidth: Schema.optionalKey(Schema.Number),
  frameHeight: Schema.optionalKey(Schema.Number),
});
export type PreviewCaptureControlCommand = {
  readonly kind: "preview.capture";
  readonly x?: number;
  readonly y?: number;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
};

export const PreviewCloseControlCommandSchema = Schema.Struct({
  kind: Schema.Literal("preview.close"),
  target: Schema.optionalKey(Schema.Literals(["all", "browser", "dev_server"])),
  reason: Schema.optionalKey(Schema.String),
});
export type PreviewCloseControlCommand = {
  readonly kind: "preview.close";
  readonly target?: "all" | "browser" | "dev_server";
  readonly reason?: string;
};

export type PreviewDiscoveredPortResult = {
  readonly port: number;
  readonly address: string;
  readonly pid: number | null;
  readonly cwd: string | null;
  readonly url: string;
};

export type PreviewBrowserStateResult = {
  readonly open: boolean;
  readonly previewId: string | null;
  readonly url: string | null;
  readonly title: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly paused: boolean;
  readonly sandboxMode: string | null;
  readonly startedAt: string | null;
  readonly lastActivityAt: string | null;
  readonly idleDeadlineAt: string | null;
  readonly frameSeq: number;
};

export type PreviewDevServerStateResult = {
  readonly running: boolean;
  readonly pid: number | null;
  readonly port: number | null;
  readonly commandHash: string | null;
  readonly startedAt: string | null;
  readonly lastActivityAt: string | null;
  readonly idleDeadlineAt: string | null;
};

export type PreviewStatusResult = {
  readonly previewId: string | null;
  readonly available: boolean;
  readonly running: boolean;
  readonly url: string | null;
  readonly title: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly reason: string | null;
  readonly sandboxMode: string | null;
  readonly ports: readonly PreviewDiscoveredPortResult[];
  readonly devServerRunning: boolean;
  readonly devServerPid: number | null;
  readonly frameSeq: number;
  readonly browser: PreviewBrowserStateResult;
  readonly devServer: PreviewDevServerStateResult;
};

export type PreviewDevServerStartResult = {
  readonly running: boolean;
  readonly pid: number | null;
  readonly port: number | null;
  readonly commandHash: string;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly idleDeadlineAt: string;
  readonly ports: readonly PreviewDiscoveredPortResult[];
};

export type PreviewCaptureMimeType = "image/png" | "image/jpeg";

export type PreviewCaptureResult = {
  readonly url: string;
  readonly selector: string;
  readonly html: string;
  readonly css: string;
  readonly mimeType: PreviewCaptureMimeType;
  readonly filename: string;
  readonly dataUrl: string;
  readonly pngBase64: string;
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
};

export type PreviewFramePayload = {
  readonly sessionId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly mimeType: "image/jpeg";
  readonly dataBase64: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
};

export type PreviewCloseResult = {
  readonly closed: boolean;
  readonly previewId: string | null;
  readonly devServerStopped: boolean;
};

export const RunnerControlCommandSchema = Schema.Union([
  WorkspaceFilesListControlCommandSchema,
  WorkspaceFileReadControlCommandSchema,
  WorkspaceFileWriteControlCommandSchema,
  GitAcceptConfigControlCommandSchema,
  CheckpointPreviewControlCommandSchema,
  CheckpointRewindControlCommandSchema,
  WorkspaceDiffControlCommandSchema,
  PullRequestPrepareControlCommandSchema,
  PullRequestPushControlCommandSchema,
  TerminalOpenControlCommandSchema,
  TerminalInputControlCommandSchema,
  TerminalResizeControlCommandSchema,
  TerminalCloseControlCommandSchema,
  PreviewStatusControlCommandSchema,
  PreviewStartControlCommandSchema,
  PreviewDevServerStartControlCommandSchema,
  PreviewNavigateControlCommandSchema,
  PreviewInputControlCommandSchema,
  PreviewResizeControlCommandSchema,
  PreviewCaptureControlCommandSchema,
  PreviewCloseControlCommandSchema,
]);
export type RunnerControlCommand =
  | WorkspaceFilesListControlCommand
  | WorkspaceFileReadControlCommand
  | WorkspaceFileWriteControlCommand
  | GitAcceptConfigControlCommand
  | CheckpointPreviewControlCommand
  | CheckpointRewindControlCommand
  | WorkspaceDiffControlCommand
  | PullRequestPrepareControlCommand
  | PullRequestPushControlCommand
  | TerminalOpenControlCommand
  | TerminalInputControlCommand
  | TerminalResizeControlCommand
  | TerminalCloseControlCommand
  | PreviewStatusControlCommand
  | PreviewStartControlCommand
  | PreviewDevServerStartControlCommand
  | PreviewNavigateControlCommand
  | PreviewInputControlCommand
  | PreviewResizeControlCommand
  | PreviewCaptureControlCommand
  | PreviewCloseControlCommand;

export const CheckpointCreatedEventSchema = Schema.Struct({
  type: Schema.Literal("checkpoint.created"),
  checkpointId: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  changeCount: Schema.Number,
  changesTruncated: Schema.Boolean,
  untrackedTruncated: Schema.optionalKey(Schema.Boolean),
  skippedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CheckpointCreatedRunnerEvent = {
  readonly type: "checkpoint.created";
  readonly checkpointId: string;
  readonly messageId: string | null;
  readonly changeCount: number;
  readonly changesTruncated: boolean;
  readonly untrackedTruncated?: boolean;
  readonly skippedPaths?: readonly string[];
};

export const ControlInvokeEventSchema = Schema.Struct({
  type: Schema.Literal("control.invoke"),
  requestId: Schema.String,
  ownerUserId: Schema.String,
  expiresAt: Schema.optionalKey(Schema.String),
  /** Relative remaining TTL in ms computed by the server at delivery (clock-skew safe). */
  ttlRemainingMs: Schema.optionalKey(Schema.Number),
  command: RunnerControlCommandSchema,
});
export type ControlInvokeConsoleEvent = {
  readonly type: "control.invoke";
  readonly requestId: string;
  readonly ownerUserId: string;
  readonly expiresAt?: string;
  readonly ttlRemainingMs?: number;
  readonly command: RunnerControlCommand;
};

export const ControlResultEventSchema = Schema.Struct({
  type: Schema.Literal("control.result"),
  requestId: Schema.String,
  ok: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  payloadJson: Schema.NullOr(Schema.String),
});
export type ControlResultRunnerEvent = {
  readonly type: "control.result";
  readonly requestId: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

export const TerminalOutputEventSchema = Schema.Struct({
  type: Schema.Literal("terminal.output"),
  ptyId: Schema.String,
  data: Schema.String,
  seq: Schema.Number,
});
export type TerminalOutputRunnerEvent = {
  readonly type: "terminal.output";
  readonly ptyId: string;
  readonly data: string;
  readonly seq: number;
};

export const TerminalClosedEventSchema = Schema.Struct({
  type: Schema.Literal("terminal.closed"),
  ptyId: Schema.String,
  reason: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
});
export type TerminalClosedRunnerEvent = {
  readonly type: "terminal.closed";
  readonly ptyId: string;
  readonly reason: string | null;
  readonly exitCode: number | null;
};

export const PreviewFrameEventSchema = Schema.Struct({
  type: Schema.Literal("preview.frame"),
  previewId: Schema.String,
  frameSeq: Schema.Number,
  mimeType: Schema.Literal("image/jpeg"),
  dataBase64: Schema.String,
  sha256: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
});
export type PreviewFrameRunnerEvent = {
  readonly type: "preview.frame";
  readonly previewId: string;
  readonly frameSeq: number;
  readonly mimeType: "image/jpeg";
  readonly dataBase64: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
};

export const PreviewClosedEventSchema = Schema.Struct({
  type: Schema.Literal("preview.closed"),
  previewId: Schema.String,
  reason: Schema.NullOr(Schema.String),
});
export type PreviewClosedRunnerEvent = {
  readonly type: "preview.closed";
  readonly previewId: string;
  readonly reason: string | null;
};

/** Console → runner commands. */
export const ConsoleToRunnerEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session.start"),
    /** Org that owns this runner session. Attach and control must match it. */
    orgId: Schema.String,
    workspaceRoot: Schema.String,
    codingAgent: Schema.NullOr(Schema.String),
    modelId: Schema.NullOr(Schema.String),
    hostPreference: Schema.optionalKey(Schema.Literals(["runner", "local_fallback"])),
    repository: Schema.optionalKey(Schema.NullOr(SessionRepositorySchema)),
    /** ADR 0022: opaque org/host secret refs — never raw credential values. */
    modelSecretRefs: Schema.optionalKey(Schema.Array(ModelSecretRefSchema)),
    /** Per-turn ClawQL MCP servers for ACP session/new. */
    mcpServers: Schema.optionalKey(Schema.Array(SessionMcpServerSchema)),
    /** Admin-recorded skill directories attached to ACP session/new. */
    additionalDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
    /** T08: customer-computer project. Empty workspaceRoot means the runner chooses. */
    projectId: Schema.optionalKey(Schema.String),
    /** Thread owner (T42 controls refuse any other user, including admins). */
    ownerUserId: Schema.optionalKey(Schema.String),
    /** Last runner event seq the cloud already stored for this thread. */
    lastSeq: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("session.prompt"),
    text: Schema.String,
    queued: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("session.cancel"),
  }),
  Schema.Struct({
    type: Schema.Literal("session.close"),
  }),
  Schema.Struct({
    type: Schema.Literal("session.attach"),
    lastSeq: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("permission.decide"),
    permissionId: Schema.String,
    outcome: PermissionOutcomeSchema,
    argumentDigest: Schema.NullOr(Schema.String),
    highTierProof: Schema.NullOr(HighTierProofSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("org.purge_local"),
    orgId: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  }),
  ControlInvokeEventSchema,
]);
export type ConsoleToRunnerEvent = typeof ConsoleToRunnerEventSchema.Type;

/** Runner → console notifications. */
export const RunnerToConsoleEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session.started"),
    hostLabel: Schema.String,
    workspaceRoot: Schema.String,
    codingAgent: Schema.NullOr(Schema.String),
    runnerKind: RunnerKindSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("session.status"),
    status: ConsoleRunnerSessionStatusSchema,
    reason: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("activity.append"),
    id: Schema.String,
    kind: ActivityKindSchema,
    title: Schema.String,
    detail: Schema.String,
    policyDecision: Schema.NullOr(PolicyDecisionSchema),
    taintLabels: Schema.NullOr(Schema.Array(Schema.String)),
    wormEntryId: Schema.NullOr(Schema.String),
    checkpointRef: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("message.append"),
    id: Schema.String,
    role: MessageRoleSchema,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("message.delta"),
    id: Schema.String,
    textDelta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("change.upsert"),
    path: Schema.String,
    status: ChangeStatusSchema,
    diff: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("change.remove"),
    path: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("permission.request"),
    permissionId: Schema.String,
    prompt: Schema.String,
    argumentDigest: Schema.NullOr(Schema.String),
    wormEntryId: Schema.NullOr(Schema.String),
    title: Schema.optionalKey(Schema.String),
    argumentsJson: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("session.error"),
    code: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("session.heartbeat"),
    seqAck: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("git.config_refused"),
    reason: Schema.String,
    pendingConfigHash: Schema.String,
    changedSettings: Schema.Array(GitChangedSettingSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("git.config_cleared"),
  }),
  CheckpointCreatedEventSchema,
  ControlResultEventSchema,
  TerminalOutputEventSchema,
  TerminalClosedEventSchema,
  PreviewFrameEventSchema,
  PreviewClosedEventSchema,
]);
export type RunnerToConsoleEvent = typeof RunnerToConsoleEventSchema.Type;

export const ConsoleToRunnerEnvelopeSchema = Schema.Struct({
  protocolVersion: Schema.Literal(CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION),
  direction: Schema.Literal("console_to_runner"),
  sessionId: Schema.String,
  seq: Schema.Number,
  at: Schema.String,
  event: ConsoleToRunnerEventSchema,
});
export type ConsoleToRunnerEnvelope = typeof ConsoleToRunnerEnvelopeSchema.Type;

export const RunnerToConsoleEnvelopeSchema = Schema.Struct({
  protocolVersion: Schema.Literal(CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION),
  direction: Schema.Literal("runner_to_console"),
  sessionId: Schema.String,
  seq: Schema.Number,
  at: Schema.String,
  event: RunnerToConsoleEventSchema,
});
export type RunnerToConsoleEnvelope = typeof RunnerToConsoleEnvelopeSchema.Type;

export const SessionEnvelopeSchema = Schema.Union([
  ConsoleToRunnerEnvelopeSchema,
  RunnerToConsoleEnvelopeSchema,
]);
export type SessionEnvelope = typeof SessionEnvelopeSchema.Type;

export type DecodeSessionEnvelopeError = Schema.SchemaError;

export const decodeSessionEnvelopeEffect = (
  raw: unknown
): Effect.Effect<SessionEnvelope, DecodeSessionEnvelopeError> =>
  Schema.decodeUnknownEffect(SessionEnvelopeSchema)(raw);

export const decodeSessionEnvelopeSync = (raw: unknown): SessionEnvelope =>
  Schema.decodeUnknownSync(SessionEnvelopeSchema)(raw);

export const encodeSessionEnvelopeSync = (envelope: SessionEnvelope): unknown =>
  Schema.encodeSync(SessionEnvelopeSchema)(envelope);

/** Relative path of the checked-in JSON Schema artifact (package root). */
export const CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH =
  "schemas/console-runner-session.protocol.v1.json" as const;

/**
 * Build the draft-2020-12 JSON Schema document for the session envelope.
 * Used by the generator script and the drift test.
 */
export const buildConsoleRunnerSessionJsonSchemaDocument = (): unknown =>
  Schema.toJsonSchemaDocument(SessionEnvelopeSchema);

import { handleHostedBrowser } from "./browser";
import { handleCreateGuestLink, handleRevokeGuestLink } from "./guest-links";
import {
  handleClaimLocalComplete,
  handleRecordLocalFailure,
  handleRecordLocalReply,
} from "./local-replies";
import { handleSaveToMemory, handleSetMemoryEnabled } from "./memory";
import {
  handleApproveChallenge,
  handleDecidePermission,
  handleRegisterAcpAgent,
} from "./permissions";
import { handleOpenPullRequest, handleWatchPullRequest } from "./pull-requests";
import {
  handleAddRepository,
  handleEnsureRepositoryBase,
  handleEvictRepositoryBase,
  handleRemoveRepository,
  handleSetRepositoryCommands,
  handleSetRepositoryIncludePaths,
  handleSetRepositoryMcp,
} from "./repositories";
import { handleSendAgentChatTurn } from "./send";
import {
  handleArchiveSession,
  handleDelegateSession,
  handleDeleteSession,
  handleForkSession,
  handlePreviewRevertTurn,
  handleRenameSession,
  handleRevertTurn,
  handleStopTurn,
} from "./sessions";
import { handleAgentChatTerminalAction } from "./terminal";
import type { AgentChatActionHandler } from "./types";
import {
  handleAcceptGitConfig,
  handleStartDevServer,
  handleWorkspaceCommandOrWrite,
} from "./workspace";

export const AGENT_CHAT_POST_ACTIONS = [
  "register_acp_agent",
  "create_guest_link",
  "revoke_guest_link",
  "add_repository",
  "set_repository_commands",
  "set_repository_include_paths",
  "set_repository_mcp",
  "pty_status",
  "pty_decide",
  "pty_create",
  "pty_attach",
  "pty_input",
  "pty_resize",
  "pty_read",
  "pty_close",
  "start_dev_server",
  "hosted_browser",
  "run_workspace_command",
  "write_workspace_file",
  "accept_git_config",
  "remove_repository",
  "ensure_repository_base",
  "evict_repository_base",
  "rename_session",
  "archive_session",
  "delete_session",
  "fork_session",
  "delegate_session",
  "preview_revert_turn",
  "revert_turn",
  "stop_turn",
  "approve_challenge",
  "decide_permission",
  "open_pull_request",
  "watch_pull_request",
  "record_local_reply",
  "record_local_failure",
  "claim_local_complete",
  "set_memory_enabled",
  "save_to_memory",
] as const;

export const AGENT_CHAT_POST_HANDLERS: Record<string, AgentChatActionHandler> = {
  register_acp_agent: handleRegisterAcpAgent,
  create_guest_link: handleCreateGuestLink,
  revoke_guest_link: handleRevokeGuestLink,
  add_repository: handleAddRepository,
  set_repository_commands: handleSetRepositoryCommands,
  set_repository_include_paths: handleSetRepositoryIncludePaths,
  set_repository_mcp: handleSetRepositoryMcp,
  pty_status: handleAgentChatTerminalAction,
  pty_decide: handleAgentChatTerminalAction,
  pty_create: handleAgentChatTerminalAction,
  pty_attach: handleAgentChatTerminalAction,
  pty_input: handleAgentChatTerminalAction,
  pty_resize: handleAgentChatTerminalAction,
  pty_read: handleAgentChatTerminalAction,
  pty_close: handleAgentChatTerminalAction,
  start_dev_server: handleStartDevServer,
  hosted_browser: handleHostedBrowser,
  run_workspace_command: handleWorkspaceCommandOrWrite,
  write_workspace_file: handleWorkspaceCommandOrWrite,
  accept_git_config: handleAcceptGitConfig,
  remove_repository: handleRemoveRepository,
  ensure_repository_base: handleEnsureRepositoryBase,
  evict_repository_base: handleEvictRepositoryBase,
  rename_session: handleRenameSession,
  archive_session: handleArchiveSession,
  delete_session: handleDeleteSession,
  fork_session: handleForkSession,
  delegate_session: handleDelegateSession,
  preview_revert_turn: handlePreviewRevertTurn,
  revert_turn: handleRevertTurn,
  stop_turn: handleStopTurn,
  approve_challenge: handleApproveChallenge,
  decide_permission: handleDecidePermission,
  open_pull_request: handleOpenPullRequest,
  watch_pull_request: handleWatchPullRequest,
  record_local_reply: handleRecordLocalReply,
  record_local_failure: handleRecordLocalFailure,
  claim_local_complete: handleClaimLocalComplete,
  set_memory_enabled: handleSetMemoryEnabled,
  save_to_memory: handleSaveToMemory,
};

export { resolveAgentChatPostHandler } from "./resolve-post-handler";
export { handleSendAgentChatTurn };
export type { AgentChatActionContext, AgentChatPostBody } from "./types";

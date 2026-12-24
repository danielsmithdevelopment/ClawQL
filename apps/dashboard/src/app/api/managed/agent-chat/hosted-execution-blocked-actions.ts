/** Agent Chat GET queries and POST actions that hosted servers refuse. */
export const HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS = {
  getQueries: ["workspaceFiles", "workspaceFile", "browser", "browserFrame"] as const,
  getDiffScopes: ["branch", "unstaged"] as const,
  postActions: [
    "pty_status",
    "pty_decide",
    "pty_create",
    "pty_attach",
    "pty_input",
    "pty_resize",
    "pty_read",
    "register_acp_agent",
    "start_dev_server",
    "hosted_browser",
    "run_workspace_command",
    "write_workspace_file",
    "ensure_repository_base",
    "evict_repository_base",
    "revert_turn",
    "open_pull_request",
  ] as const,
} as const;

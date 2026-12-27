import { describe, expect, it } from "vitest";

import {
  AGENT_CHAT_POST_ACTIONS,
  AGENT_CHAT_POST_HANDLERS,
} from "@/lib/managed/agent-chat-actions";

/** Action names the Agent Chat POST route accepted before the T00 split. */
const PREVIOUSLY_ACCEPTED_ACTIONS = [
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

describe("Agent Chat POST action lookup", () => {
  it("still accepts every action name accepted before the split", () => {
    expect([...AGENT_CHAT_POST_ACTIONS].sort()).toEqual([...PREVIOUSLY_ACCEPTED_ACTIONS].sort());
    for (const action of PREVIOUSLY_ACCEPTED_ACTIONS) {
      expect(AGENT_CHAT_POST_HANDLERS[action], action).toEqual(expect.any(Function));
    }
  });
});

/** Stage catalogs. Titles match T22. */

export const STAGE1 = [
  { id: "1", title: "Two new orgs sign up while everything is running. Nothing is restarted." },
  { id: "2", title: "Org A creates an API key and uses it at once." },
  { id: "3", title: "Org A adds a model key and gets a streamed answer." },
  {
    id: "4",
    title:
      "Org A allows one cloud provider to read documents, uploads a PDF, asks about page 2, and the source opens page 2.",
  },
  {
    id: "5",
    title:
      "Org A creates an API key marked with that provider. MCP memory_recall finds the PDF. A key with no provider gets withheld: 1 and no text.",
  },
  {
    id: "6",
    title:
      "Org A pairs a computer, starts a coding agent, approves one action, rejects another, and sees the changes.",
  },
  {
    id: "7",
    title: "Org A rewinds a turn, edits a file, uses the terminal, opens the preview, and opens a pull request.",
  },
  { id: "8", title: "The network is cut for 60 seconds mid-turn. The turn finishes with nothing lost or repeated." },
  { id: "9", title: "The runner is stopped. The screen says offline. It starts again and works." },
  { id: "10", title: "Org A disconnects the computer. It is locked out within 30 seconds." },
  {
    id: "11",
    title:
      "Org B repeats steps 2 to 7. Org B then tries every id from org A: thread, runner, file, connection, note, guest link. All refused.",
  },
  {
    id: "12",
    title: "Org A uploads a scan and a Word file and gets a correct answer from each, with a source that opens the right place.",
  },
  {
    id: "13",
    title: "Member A keeps a document private. Member B cannot find it in chat, search, the Documents page, or through MCP.",
  },
  { id: "14", title: "The audit log is made to fail. An approval is refused and nothing runs. Rejecting still works." },
  {
    id: "15",
    title:
      "In hosted mode, every blocked action from T01 on a thread with no computer is refused, and no unexpected process ran in the console container.",
  },
  { id: "16", title: "A member is removed. Their sessions, runner and API keys stop working." },
  {
    id: "17",
    title:
      "Org A is deleted. A search of the whole disk and database for a unique word from its PDF finds nothing, apart from audit records that are kept on purpose.",
  },
  { id: "18", title: "All logs are searched for every token, key and code used in the run. None found." },
  {
    id: "19",
    title:
      "An org that has not allowed cloud use of documents uploads a PDF with a unique word. After a cloud chat, a coding agent turn and MCP memory_recall, fake outside services never received that word.",
  },
  { id: "20", title: "Steps 1 to 18 pass again with two consoles and two gateways running." },
  { id: "21", title: "A deploy of a new version happens during steps 3 to 8. Nothing is lost." },
];

export const STAGE2 = [
  { id: "22", title: "One prompt goes to three agents, and one result is kept." },
  { id: "23", title: "A custom MCP server and a Google account work for org A and are refused for org B." },
  { id: "24", title: "A removed member's phone key and alerts stop working." },
];

export const STAGE3 = [
  {
    id: "25",
    title:
      "Ontologiql Local runs with the internet blocked. Sign in, upload, ask, and open the source page all work. The network recording shows no outside connection.",
  },
  {
    id: "26",
    title:
      "Member B, with no computer, gets an answer from member A's shared computer. That computer is killed mid-job and another shared computer finishes it. Org B's computer never receives org A's job.",
  },
  {
    id: "27",
    title:
      "Member B starts a coding agent that runs in a container on member A's computer. It cannot read a file in member A's home folder, and its change comes back as a diff.",
  },
];

export function stepsForStage(stage) {
  if (stage >= 3) return [...STAGE1, ...STAGE2, ...STAGE3];
  if (stage >= 2) return [...STAGE1, ...STAGE2];
  return STAGE1;
}

/** T01 blocked POST actions on a thread with no computer. */
export const T01_BLOCKED_POST_ACTIONS = [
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
];

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { AgentChatTerminal } from "@/components/managed/AgentChatTerminal";
import {
  FILE_SEARCH_DEBOUNCE_MS,
  createFileSearchDebouncer,
  type FileSearchDebouncer,
} from "@/lib/managed/file-search-debounce";
import { Button } from "@/components/ui/button";
import {
  closeManagedAgentChatTerminal,
  decideManagedAgentChatTerminal,
  fetchManagedAgentChatBrowserStatus,
  fetchManagedAgentChatTerminal,
  fetchManagedAgentChatWorkspaceFileEntry,
  fetchManagedAgentChatWorkspaceListing,
  postManagedAgentChatBrowser,
  runManagedAgentChatWorkspaceCommand,
  startManagedAgentChatDevServer,
  writeManagedAgentChatWorkspaceFile,
  type ManagedAgentChatBrowserPort,
  type ManagedAgentChatSession,
  type ManagedAgentChatTerminalStatus,
  type ManagedPairedComputer,
} from "@/lib/managed/client";

type Pane = "changes" | "files" | "terminal" | "preview";

export function AgentChatWorkspacePane({
  session,
  pane,
  onPane,
  onSession,
  onVisualReply,
  changes,
  canRunShell,
  hostExecution = true,
  runner = null,
}: {
  readonly session: ManagedAgentChatSession | null;
  readonly pane: Pane;
  readonly onPane: (pane: Pane) => void;
  readonly onSession: (session: ManagedAgentChatSession) => void;
  readonly onVisualReply?: (draft: string, pngBase64: string) => void;
  readonly changes: ReactNode;
  readonly canRunShell: boolean;
  readonly hostExecution?: boolean;
  readonly runner?: ManagedPairedComputer | null;
}) {
  const filesEnabled =
    hostExecution || Boolean(runner?.mine && runner.capabilities?.files === true);
  const terminalEnabled =
    hostExecution || Boolean(runner?.mine && runner.capabilities?.terminal === true);
  const previewEnabled =
    hostExecution || Boolean(runner?.mine && runner.capabilities?.preview === true);
  const visiblePanes: readonly Pane[] = [
    "changes",
    ...(filesEnabled ? (["files"] as const) : []),
    ...(terminalEnabled ? (["terminal"] as const) : []),
    ...(previewEnabled ? (["preview"] as const) : []),
  ];
  const activePane: Pane = visiblePanes.includes(pane) ? pane : "changes";
  const canUseTerminal = hostExecution ? canRunShell : Boolean(runner?.mine);
  const runnerOffline = !hostExecution && Boolean(runner && (!runner.online || runner.revokedAt));
  const [files, setFiles] = useState<readonly string[]>([]);
  const [directories, setDirectories] = useState<readonly string[]>([]);
  const [currentDir, setCurrentDir] = useState("");
  const [fileQueryInput, setFileQueryInput] = useState("");
  const [committedFileQuery, setCommittedFileQuery] = useState("");
  const [filesTruncated, setFilesTruncated] = useState(false);
  const [filesTotalSeen, setFilesTotalSeen] = useState(0);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [openHash, setOpenHash] = useState("");
  const [editor, setEditor] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<ManagedAgentChatTerminalStatus | null>(null);
  const [browserAvailable, setBrowserAvailable] = useState(false);
  const [browserRunning, setBrowserRunning] = useState(false);
  const [browserApproval, setBrowserApproval] = useState<"required" | "allowed" | "rejected">(
    "required"
  );
  const [devServerApproval, setDevServerApproval] = useState<"required" | "allowed" | "rejected">(
    "required"
  );
  const [devServerRunning, setDevServerRunning] = useState(false);
  const [storedStartCommand, setStoredStartCommand] = useState<string | null>(null);
  const [storedStartCommandHash, setStoredStartCommandHash] = useState<string | null>(null);
  const [browserReason, setBrowserReason] = useState<string | null>(null);
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [ports, setPorts] = useState<readonly ManagedAgentChatBrowserPort[]>([]);
  const [frameTick, setFrameTick] = useState(0);
  const [frameObjectUrl, setFrameObjectUrl] = useState<string | null>(null);
  const frameEtagRef = useRef<string | null>(null);
  const frameObjectUrlRef = useRef<string | null>(null);
  const [captureMode, setCaptureMode] = useState(false);
  const [typeDraft, setTypeDraft] = useState("");
  const frameRef = useRef<HTMLImageElement | null>(null);
  const searchDebouncerRef = useRef<FileSearchDebouncer | null>(null);

  useEffect(() => {
    const debouncer = createFileSearchDebouncer(
      (next) => setCommittedFileQuery(next),
      FILE_SEARCH_DEBOUNCE_MS
    );
    searchDebouncerRef.current = debouncer;
    return () => {
      debouncer.cancel();
      searchDebouncerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!filesEnabled || runnerOffline || !session || activePane !== "files") return;
    let cancelled = false;
    void fetchManagedAgentChatWorkspaceListing(session.id, {
      dir: currentDir || undefined,
      query: committedFileQuery.trim() || undefined,
    })
      .then((listed) => {
        if (cancelled) return;
        setFiles(listed.files);
        setDirectories(listed.directories);
        setFilesTruncated(listed.truncated);
        setFilesTotalSeen(listed.totalSeen);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setNote(error instanceof Error ? error.message : "Could not list files");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activePane, committedFileQuery, currentDir, filesEnabled, runnerOffline, session]);

  useEffect(() => {
    if (
      !terminalEnabled ||
      runnerOffline ||
      !session ||
      activePane !== "terminal" ||
      !canUseTerminal
    ) {
      return;
    }
    let cancelled = false;
    void fetchManagedAgentChatTerminal(session.id)
      .then((status) => {
        if (!cancelled) setTerminal(status);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setTerminal({
            available: false,
            reason:
              error instanceof Error
                ? error.message
                : "The terminal is unavailable because the connected computer is not reachable. Check that it is online and try again.",
            approval: "required",
            pty: null,
            hostLabel: null,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activePane, canUseTerminal, runnerOffline, session, terminalEnabled]);

  useEffect(() => {
    if (!previewEnabled || runnerOffline || !session || activePane !== "preview") return;
    let cancelled = false;
    const refresh = () => {
      void fetchManagedAgentChatBrowserStatus(session.id)
        .then((status) => {
          if (cancelled) return;
          setBrowserAvailable(status.available);
          setBrowserRunning(status.running);
          setBrowserApproval(
            status.browserApproval ?? status.approval ?? (hostExecution ? "allowed" : "required")
          );
          setDevServerApproval(
            status.devServerApproval ?? (hostExecution ? "allowed" : "required")
          );
          setDevServerRunning(Boolean(status.devServerRunning));
          setStoredStartCommand(status.storedStartCommand ?? null);
          setStoredStartCommandHash(status.storedStartCommandHash ?? null);
          setBrowserReason(status.reason);
          setBrowserUrl(status.url);
          setPorts(status.ports);
          if (hostExecution && status.available) setFrameTick((tick) => tick + 1);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setBrowserAvailable(false);
          setBrowserRunning(false);
          setBrowserReason(
            error instanceof Error ? error.message : "The preview browser is unavailable."
          );
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activePane, hostExecution, previewEnabled, runnerOffline, session]);

  useEffect(() => {
    if (
      hostExecution ||
      !previewEnabled ||
      runnerOffline ||
      !session ||
      activePane !== "preview" ||
      !browserRunning
    ) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const pollFrame = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const headers: Record<string, string> = {};
        if (frameEtagRef.current) headers["if-none-match"] = frameEtagRef.current;
        const res = await fetch(
          `/api/managed/agent-chat?sessionId=${encodeURIComponent(session.id)}&browserFrame=1`,
          { headers, cache: "no-store" }
        );
        if (cancelled) return;
        const nextUrl = res.headers.get("x-clawql-browser-url");
        if (nextUrl) setBrowserUrl(nextUrl);
        if (res.status === 304) return;
        if (!res.ok) return;
        const etag = res.headers.get("etag");
        if (etag) frameEtagRef.current = etag;
        const blob = await res.blob();
        if (cancelled) return;
        const nextObjectUrl = URL.createObjectURL(blob);
        const prev = frameObjectUrlRef.current;
        frameObjectUrlRef.current = nextObjectUrl;
        setFrameObjectUrl(nextObjectUrl);
        if (prev) URL.revokeObjectURL(prev);
      } catch {
        // Transient poll errors retry on the next tick.
      } finally {
        inFlight = false;
      }
    };
    void pollFrame();
    const timer = window.setInterval(() => {
      void pollFrame();
    }, 350);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    activePane,
    browserRunning,
    frameTick,
    hostExecution,
    previewEnabled,
    runnerOffline,
    session,
  ]);

  useEffect(() => {
    return () => {
      if (frameObjectUrlRef.current) {
        URL.revokeObjectURL(frameObjectUrlRef.current);
        frameObjectUrlRef.current = null;
      }
    };
  }, []);

  const result = session?.lastCommandResult ?? null;
  const effectiveTerminal: ManagedAgentChatTerminalStatus | null = runnerOffline
    ? {
        available: false,
        reason: "Your computer is offline. Reconnect your computer to use the terminal.",
        approval: "required",
        pty: null,
        hostLabel: runner?.label ?? null,
      }
    : terminal;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap gap-1 border-b px-2 py-2 max-md:hidden">
        {visiblePanes.map((item) => (
          <Button
            key={item}
            type="button"
            size="sm"
            variant={activePane === item ? "default" : "ghost"}
            data-testid={`agent-chat-pane-${item}`}
            onClick={() => onPane(item)}
          >
            {item === "changes"
              ? "Changes"
              : item === "files"
                ? "Files"
                : item === "terminal"
                  ? "Terminal"
                  : "Browser"}
          </Button>
        ))}
      </div>
      {activePane === "changes" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{changes}</div>
      ) : null}
      {filesEnabled && activePane === "files" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-files">
          {!session ? (
            <p className="text-sm text-muted-foreground">Open a thread to edit its files.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                data-testid="agent-chat-files-search"
                className="h-8 min-w-36 flex-1 rounded-md border bg-background px-2 text-xs"
                value={fileQueryInput}
                onChange={(event) => {
                  const next = event.target.value;
                  setFileQueryInput(next);
                  searchDebouncerRef.current?.schedule(next);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    searchDebouncerRef.current?.flush(fileQueryInput);
                  }
                }}
                placeholder="Search files..."
              />
              {currentDir ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-files-up"
                  onClick={() => {
                    const parts = currentDir.split("/").filter(Boolean);
                    parts.pop();
                    setCurrentDir(parts.join("/"));
                  }}
                >
                  Up
                </Button>
              ) : null}
            </div>
          )}
          {session && currentDir ? (
            <p className="text-xs text-muted-foreground" data-testid="agent-chat-files-dir">
              Folder: {currentDir}
            </p>
          ) : null}
          {session && filesTruncated ? (
            <p className="text-xs text-muted-foreground" data-testid="agent-chat-files-truncated">
              {committedFileQuery.trim()
                ? `Showing ${files.length} of ${filesTotalSeen} matching files. Narrow your search to see more.`
                : `Showing ${files.length + directories.length} of ${filesTotalSeen} items. Open a folder or search to narrow results.`}
            </p>
          ) : null}
          {session && directories.length > 0 ? (
            <div className="flex flex-wrap gap-1" data-testid="agent-chat-files-dirs">
              {directories.map((dir) => (
                <Button
                  key={dir}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setCurrentDir(dir)}
                >
                  {dir}/
                </Button>
              ))}
            </div>
          ) : null}
          {session && runnerOffline ? (
            <p className="text-sm text-muted-foreground" data-testid="agent-chat-files-offline">
              Your computer is offline. Reconnect your computer to browse workspace files.
            </p>
          ) : null}
          {session && !runnerOffline && files.length === 0 && directories.length === 0 ? (
            <p className="text-sm text-muted-foreground">No files in this workspace yet.</p>
          ) : null}
          <ul className="max-h-40 overflow-y-auto text-sm">
            {files.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  className="inline-flex min-h-11 max-w-full items-center truncate text-left underline-offset-2 hover:underline"
                  onClick={() => {
                    if (!session) return;
                    setOpenPath(path);
                    setOpenHash("");
                    void fetchManagedAgentChatWorkspaceFileEntry(session.id, path)
                      .then((entry) => {
                        setEditor(entry.content);
                        setOpenHash(entry.contentHash);
                      })
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Could not open file");
                      });
                  }}
                >
                  {path}
                </button>
              </li>
            ))}
          </ul>
          {openPath ? (
            <>
              <textarea
                data-testid="agent-chat-file-editor"
                className="min-h-40 flex-1 rounded-md border bg-background p-2 font-mono text-xs"
                value={editor}
                onChange={(event) => setEditor(event.target.value)}
              />
              <Button
                type="button"
                size="sm"
                data-testid="agent-chat-file-save"
                onClick={() => {
                  if (!session || !openPath) return;
                  void writeManagedAgentChatWorkspaceFile({
                    sessionId: session.id,
                    path: openPath,
                    content: editor,
                    ifMatchContentHash: openHash,
                  })
                    .then((saved) => {
                      setOpenHash(saved.contentHash);
                      setNote(`Saved ${openPath}`);
                    })
                    .catch((error: unknown) => {
                      setNote(error instanceof Error ? error.message : "Could not save");
                    });
                }}
              >
                Save
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {terminalEnabled && activePane === "terminal" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-terminal">
          <p className="text-xs text-muted-foreground" data-testid="agent-chat-command-limits">
            {hostExecution
              ? "Interactive terminal on this computer. The working directory is this session workspace. Run setup and Run checks still record that command's exit status."
              : "Interactive terminal on your paired computer inside this thread's worktree. Only you can use it, and it closes automatically after 30 minutes of inactivity."}
          </p>
          {canUseTerminal ? null : (
            <p className="text-sm text-muted-foreground" data-testid="agent-chat-shell-admin">
              {hostExecution
                ? "The terminal is limited to org admins. It runs on this computer, outside the gateway, and opening it still requires approval."
                : "Only the thread owner can open the terminal on their own computer."}
            </p>
          )}
          {canUseTerminal && effectiveTerminal && !effectiveTerminal.available ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="agent-chat-terminal-unavailable"
            >
              {effectiveTerminal.reason ??
                (hostExecution
                  ? "The terminal is unavailable because this computer is not reachable. Check that it is online and try again."
                  : "Your computer is offline. Reconnect your computer to use the terminal.")}
            </p>
          ) : null}
          {canUseTerminal &&
          effectiveTerminal?.available &&
          effectiveTerminal.approval !== "allowed" ? (
            <div className="flex flex-col gap-2" data-testid="agent-chat-terminal-approval">
              <p className="text-sm text-muted-foreground">
                Approval is required before the terminal starts. Allow once or reject.
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="agent-chat-terminal-allow"
                  disabled={!session || effectiveTerminal.approval === "rejected"}
                  onClick={() => {
                    if (!session) return;
                    void decideManagedAgentChatTerminal({
                      sessionId: session.id,
                      decision: "allow-once",
                    })
                      .then(setTerminal)
                      .catch((error: unknown) => {
                        setNote(
                          error instanceof Error ? error.message : "Could not allow terminal"
                        );
                      });
                  }}
                >
                  Allow once
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-terminal-reject"
                  disabled={!session}
                  onClick={() => {
                    if (!session) return;
                    void decideManagedAgentChatTerminal({
                      sessionId: session.id,
                      decision: "reject-once",
                    })
                      .then(setTerminal)
                      .catch((error: unknown) => {
                        setNote(
                          error instanceof Error ? error.message : "Could not reject terminal"
                        );
                      });
                  }}
                >
                  Reject
                </Button>
              </div>
              {effectiveTerminal.approval === "rejected" ? (
                <p className="text-sm text-muted-foreground">The terminal was rejected.</p>
              ) : null}
            </div>
          ) : null}
          {canUseTerminal &&
          effectiveTerminal?.available &&
          effectiveTerminal.approval === "allowed" &&
          session ? (
            <>
              <AgentChatTerminal
                sessionId={session.id}
                onClosed={(reason) => {
                  setNote(reason || "Terminal closed.");
                  void fetchManagedAgentChatTerminal(session.id)
                    .then(setTerminal)
                    .catch(() => undefined);
                }}
              />
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-terminal-close"
                  onClick={() => {
                    void closeManagedAgentChatTerminal({ sessionId: session.id })
                      .then(() => fetchManagedAgentChatTerminal(session.id))
                      .then(setTerminal)
                      .catch((error: unknown) => {
                        setNote(
                          error instanceof Error ? error.message : "Could not close terminal"
                        );
                      });
                  }}
                >
                  Close terminal
                </Button>
              </div>
            </>
          ) : null}
          {hostExecution ? (
            <>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-run-setup"
                  disabled={!session}
                  onClick={() => {
                    if (!session) return;
                    void runManagedAgentChatWorkspaceCommand({
                      sessionId: session.id,
                      kind: "setup",
                    })
                      .then(onSession)
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Setup failed");
                      });
                  }}
                >
                  Run setup
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-run-checks"
                  disabled={!session}
                  onClick={() => {
                    if (!session) return;
                    void runManagedAgentChatWorkspaceCommand({
                      sessionId: session.id,
                      kind: "check",
                    })
                      .then(onSession)
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Checks failed");
                      });
                  }}
                >
                  Run checks
                </Button>
              </div>
              {result ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="agent-chat-command-result"
                >
                  {result.kind} `{result.command}`{" "}
                  {result.passed
                    ? "passed with exit 0"
                    : `did not pass (exit ${result.exitCode ?? "none"}${result.signal ? `, ${result.signal}` : ""})`}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  A check passes only when that command exits 0. A finished turn is not a pass.
                </p>
              )}
              {result?.output ? (
                <pre className="max-h-32 overflow-auto rounded-md bg-muted p-2 text-xs">
                  {result.output}
                </pre>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {previewEnabled && activePane === "preview" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-preview">
          <p className="text-xs text-muted-foreground" data-testid="agent-chat-browser-limits">
            {hostExecution
              ? "Headless Chromium runs on this computer. This pane streams that page and forwards clicks and typing. Discovered local servers for this session are listed below. Starting the org-stored command is an explicit action; a typed URL does not start a server."
              : "Preview browser runs on your computer. It opens a server that is already listening in this thread, and does not start your app. It has a fresh empty profile and zero cookies from your personal browser. Live frames are never stored on Ontologiql's servers unless you click Capture."}
          </p>
          {!session ? (
            <p className="text-sm text-muted-foreground">
              Open a thread to use the preview browser.
            </p>
          ) : null}
          {session && runnerOffline ? (
            <p className="text-sm text-muted-foreground" data-testid="agent-chat-preview-offline">
              Your computer is offline. Reconnect your computer to use the preview browser.
            </p>
          ) : null}
          {session && !runnerOffline && !browserAvailable ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="agent-chat-browser-unavailable"
            >
              {browserReason || "The preview browser is unavailable."}
            </p>
          ) : null}
          {session && !runnerOffline && !hostExecution && browserAvailable && storedStartCommand ? (
            <div
              className="flex flex-col gap-2 rounded-md border p-2"
              data-testid="agent-chat-dev-server-section"
            >
              <p className="text-xs font-medium">Stored dev server</p>
              <code
                className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-xs"
                data-testid="agent-chat-dev-server-command"
              >
                {storedStartCommand}
              </code>
              {devServerRunning ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    Dev server is running on your computer.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="agent-chat-stop-dev-server"
                    onClick={() => {
                      void postManagedAgentChatBrowser({
                        sessionId: session.id,
                        action: "close",
                        target: "dev_server",
                      })
                        .then(() => {
                          setDevServerRunning(false);
                          setDevServerApproval("required");
                          setNote("Dev server stopped.");
                        })
                        .catch((error: unknown) => {
                          setNote(
                            error instanceof Error ? error.message : "Could not stop the server"
                          );
                        });
                    }}
                  >
                    Stop server
                  </Button>
                </div>
              ) : devServerApproval !== "allowed" ? (
                <div className="flex flex-col gap-1.5" data-testid="agent-chat-dev-server-approval">
                  <p className="text-xs text-muted-foreground">
                    Review the exact command above and approve once before starting it on your
                    computer.
                  </p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      data-testid="agent-chat-dev-server-allow"
                      disabled={!storedStartCommandHash}
                      onClick={() => {
                        if (!storedStartCommandHash) return;
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "decide",
                          target: "dev_server",
                          decision: "allow-once",
                          expectedCommandHash: storedStartCommandHash,
                        })
                          .then((res) => {
                            if (res.status) {
                              setDevServerApproval(res.status.devServerApproval ?? "allowed");
                              setStoredStartCommand(
                                res.status.storedStartCommand ?? storedStartCommand
                              );
                              setStoredStartCommandHash(
                                res.status.storedStartCommandHash ?? storedStartCommandHash
                              );
                            }
                            setNote(null);
                          })
                          .catch((error: unknown) => {
                            setNote(
                              error instanceof Error
                                ? error.message
                                : "Could not allow stored server"
                            );
                          });
                      }}
                    >
                      Allow dev server once
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="agent-chat-dev-server-reject"
                      onClick={() => {
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "decide",
                          target: "dev_server",
                          decision: "reject-once",
                          expectedCommandHash: storedStartCommandHash ?? undefined,
                        })
                          .then((res) => {
                            if (res.status) {
                              setDevServerApproval(res.status.devServerApproval ?? "rejected");
                            }
                            setNote(null);
                          })
                          .catch((error: unknown) => {
                            setNote(
                              error instanceof Error
                                ? error.message
                                : "Could not reject stored server"
                            );
                          });
                      }}
                    >
                      Reject
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="agent-chat-start-dev-server"
                    onClick={() => {
                      void startManagedAgentChatDevServer({ sessionId: session.id })
                        .then((started) => {
                          onSession(started.session);
                          setPorts(started.ports);
                          setDevServerRunning(true);
                          setDevServerApproval("required");
                          setNote(null);
                        })
                        .catch((error: unknown) => {
                          setNote(
                            error instanceof Error
                              ? error.message
                              : "Could not start the stored server"
                          );
                        });
                    }}
                  >
                    Start stored server
                  </Button>
                </div>
              )}
            </div>
          ) : null}
          {session &&
          !runnerOffline &&
          !hostExecution &&
          browserAvailable &&
          !browserRunning &&
          browserApproval !== "allowed" ? (
            <div className="flex flex-col gap-2" data-testid="agent-chat-preview-approval">
              <p className="text-sm text-muted-foreground">
                Approval is required before starting the preview browser on your computer. Allow
                once or reject.
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="agent-chat-preview-allow"
                  onClick={() => {
                    void postManagedAgentChatBrowser({
                      sessionId: session.id,
                      action: "decide",
                      target: "browser",
                      decision: "allow-once",
                    })
                      .then((res) => {
                        if (res.status) {
                          setBrowserAvailable(res.status.available);
                          setBrowserRunning(res.status.running);
                          setBrowserApproval(
                            res.status.browserApproval ?? res.status.approval ?? "allowed"
                          );
                          setPorts(res.status.ports);
                        }
                        setNote(null);
                      })
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Could not allow preview");
                      });
                  }}
                >
                  Allow preview once
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-chat-preview-reject"
                  onClick={() => {
                    void postManagedAgentChatBrowser({
                      sessionId: session.id,
                      action: "decide",
                      target: "browser",
                      decision: "reject-once",
                    })
                      .then((res) => {
                        if (res.status) {
                          setBrowserAvailable(res.status.available);
                          setBrowserRunning(res.status.running);
                          setBrowserApproval(
                            res.status.browserApproval ?? res.status.approval ?? "rejected"
                          );
                        }
                        setNote(null);
                      })
                      .catch((error: unknown) => {
                        setNote(
                          error instanceof Error ? error.message : "Could not reject preview"
                        );
                      });
                  }}
                >
                  Reject
                </Button>
              </div>
              {browserApproval === "rejected" ? (
                <p className="text-sm text-muted-foreground">The preview browser was rejected.</p>
              ) : null}
            </div>
          ) : null}
          {session &&
          !runnerOffline &&
          !hostExecution &&
          browserAvailable &&
          !browserRunning &&
          browserApproval === "allowed" ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                data-testid="agent-chat-preview-start"
                onClick={() => {
                  void postManagedAgentChatBrowser({
                    sessionId: session.id,
                    action: "start",
                  })
                    .then((res) => {
                      if (res.status) {
                        setBrowserRunning(res.status.running);
                        setBrowserUrl(res.status.url);
                        setPorts(res.status.ports);
                      }
                      frameEtagRef.current = null;
                      setFrameTick((tick) => tick + 1);
                      setNote(null);
                    })
                    .catch((error: unknown) => {
                      setNote(
                        error instanceof Error
                          ? error.message
                          : "Could not start the preview browser"
                      );
                    });
                }}
              >
                Start preview
              </Button>
            </div>
          ) : null}
          {session && !runnerOffline && browserAvailable && (hostExecution || browserRunning) ? (
            <>
              <div className="flex flex-wrap gap-2">
                {hostExecution ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="agent-chat-start-dev-server"
                    onClick={() => {
                      void startManagedAgentChatDevServer({ sessionId: session.id })
                        .then((started) => {
                          onSession(started.session);
                          setPorts(started.ports);
                          setNote(null);
                        })
                        .catch((error: unknown) => {
                          setNote(
                            error instanceof Error
                              ? error.message
                              : "Could not start the stored server"
                          );
                        });
                    }}
                  >
                    Start stored server
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="agent-chat-preview-resize-desktop"
                      onClick={() => {
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "resize",
                          width: 1280,
                          height: 800,
                        }).then(() => setFrameTick((tick) => tick + 1));
                      }}
                    >
                      Desktop
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="agent-chat-preview-resize-mobile"
                      onClick={() => {
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "resize",
                          width: 390,
                          height: 844,
                        }).then(() => setFrameTick((tick) => tick + 1));
                      }}
                    >
                      Mobile
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="agent-chat-preview-close"
                      onClick={() => {
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "close",
                          target: "browser",
                        })
                          .then(() => {
                            setBrowserRunning(false);
                            setBrowserApproval("required");
                            setBrowserUrl(null);
                            frameEtagRef.current = null;
                            setFrameObjectUrl(null);
                            setNote("Preview closed.");
                          })
                          .catch((error: unknown) => {
                            setNote(
                              error instanceof Error ? error.message : "Could not close preview"
                            );
                          });
                      }}
                    >
                      Close preview
                    </Button>
                  </>
                )}
              </div>
              <div className="flex flex-wrap gap-2" data-testid="agent-chat-browser-ports">
                {ports.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No listening local servers were found for this session yet.
                  </p>
                ) : (
                  ports.map((row) => (
                    <Button
                      key={row.port}
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`agent-chat-browser-port-${row.port}`}
                      onClick={() => {
                        void postManagedAgentChatBrowser({
                          sessionId: session.id,
                          action: "navigate",
                          port: row.port,
                        })
                          .then(() => {
                            setBrowserUrl(row.url);
                            setFrameTick((tick) => tick + 1);
                            setNote(null);
                          })
                          .catch((error: unknown) => {
                            setNote(
                              error instanceof Error ? error.message : "Could not open that server"
                            );
                          });
                      }}
                    >
                      Open :{row.port}
                    </Button>
                  ))
                )}
              </div>
              <p
                className="truncate text-xs text-muted-foreground"
                data-testid="agent-chat-browser-url"
              >
                {browserUrl || "about:blank"}
              </p>
              <img
                ref={frameRef}
                alt="Preview browser"
                data-testid="agent-chat-browser-frame"
                className="min-h-64 flex-1 cursor-crosshair rounded-md border bg-background object-contain"
                src={
                  hostExecution
                    ? `/api/managed/agent-chat?sessionId=${encodeURIComponent(session.id)}&browserFrame=1&t=${frameTick}`
                    : (frameObjectUrl ?? undefined)
                }
                onWheel={(event) => {
                  if (hostExecution) return;
                  const image = frameRef.current;
                  if (!image) return;
                  const rect = image.getBoundingClientRect();
                  void postManagedAgentChatBrowser({
                    sessionId: session.id,
                    action: "input",
                    input: {
                      kind: "scroll",
                      deltaY: event.deltaY,
                      x: event.clientX - rect.left,
                      y: event.clientY - rect.top,
                    },
                  });
                }}
                onClick={(event) => {
                  const image = frameRef.current;
                  if (!image) return;
                  const rect = image.getBoundingClientRect();
                  const x = event.clientX - rect.left;
                  const y = event.clientY - rect.top;
                  const frameWidth = rect.width;
                  const frameHeight = rect.height;
                  if (captureMode) {
                    void postManagedAgentChatBrowser({
                      sessionId: session.id,
                      action: "capture",
                      x,
                      y,
                      frameWidth,
                      frameHeight,
                    })
                      .then((body) => {
                        if (body.session) onSession(body.session);
                        if (body.draft && (body.capture?.dataUrl || body.capture?.pngBase64)) {
                          onVisualReply?.(
                            body.draft,
                            body.capture.dataUrl || body.capture.pngBase64
                          );
                        }
                        setCaptureMode(false);
                        setNote("Captured the element for the next turn.");
                      })
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Could not capture");
                      });
                    return;
                  }
                  void postManagedAgentChatBrowser({
                    sessionId: session.id,
                    action: "input",
                    input: { kind: "click", x, y, frameWidth, frameHeight },
                  }).then(() => setFrameTick((tick) => tick + 1));
                }}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={captureMode ? "default" : "outline"}
                  data-testid="agent-chat-browser-capture"
                  onClick={() => setCaptureMode((value) => !value)}
                >
                  {captureMode ? "Click an element to capture" : "Capture"}
                </Button>
                <form
                  className="flex min-w-40 flex-1 gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!typeDraft) return;
                    void postManagedAgentChatBrowser({
                      sessionId: session.id,
                      action: "input",
                      input: { kind: "type", text: typeDraft },
                    }).then(() => {
                      setTypeDraft("");
                      setFrameTick((tick) => tick + 1);
                    });
                  }}
                >
                  <input
                    data-testid="agent-chat-browser-type"
                    className="h-8 flex-1 rounded-md border bg-background px-2 text-sm"
                    value={typeDraft}
                    onChange={(event) => setTypeDraft(event.target.value)}
                    placeholder="Type into the page"
                  />
                  <Button type="submit" size="sm">
                    Type
                  </Button>
                </form>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {note ? <p className="px-3 pb-2 text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

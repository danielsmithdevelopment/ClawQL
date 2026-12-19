"use client";

import { useEffect, useState, type ReactNode } from "react";

import { AgentChatTerminal } from "@/components/managed/AgentChatTerminal";
import { Button } from "@/components/ui/button";
import {
  decideManagedAgentChatTerminal,
  fetchManagedAgentChatTerminal,
  fetchManagedAgentChatWorkspaceFile,
  fetchManagedAgentChatWorkspaceFiles,
  runManagedAgentChatWorkspaceCommand,
  setManagedAgentChatPreviewUrl,
  writeManagedAgentChatWorkspaceFile,
  type ManagedAgentChatSession,
  type ManagedAgentChatTerminalStatus,
} from "@/lib/managed/client";

type Pane = "changes" | "files" | "terminal" | "preview";

export function AgentChatWorkspacePane({
  session,
  pane,
  onPane,
  onSession,
  changes,
  canRunShell,
}: {
  readonly session: ManagedAgentChatSession | null;
  readonly pane: Pane;
  readonly onPane: (pane: Pane) => void;
  readonly onSession: (session: ManagedAgentChatSession) => void;
  readonly changes: ReactNode;
  readonly canRunShell: boolean;
}) {
  const [files, setFiles] = useState<readonly string[]>([]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [editor, setEditor] = useState("");
  const [previewDraft, setPreviewDraft] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<ManagedAgentChatTerminalStatus | null>(null);
  const preview = previewDraft ?? session?.previewUrl ?? "";

  useEffect(() => {
    if (!session || pane !== "files") return;
    let cancelled = false;
    void fetchManagedAgentChatWorkspaceFiles(session.id)
      .then((listed) => {
        if (!cancelled) setFiles(listed);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setNote(error instanceof Error ? error.message : "Could not list files");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pane, session]);

  useEffect(() => {
    if (!session || pane !== "terminal" || !canRunShell) return;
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
                : "The terminal is unavailable because the console runner is not reachable.",
            approval: "required",
            pty: null,
            hostLabel: null,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canRunShell, pane, session]);

  const result = session?.lastCommandResult ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap gap-1 border-b px-2 py-2">
        {(["changes", "files", "terminal", "preview"] as const).map((item) => (
          <Button
            key={item}
            type="button"
            size="sm"
            variant={pane === item ? "default" : "ghost"}
            data-testid={`agent-chat-pane-${item}`}
            onClick={() => onPane(item)}
          >
            {item === "changes"
              ? "Changes"
              : item === "files"
                ? "Files"
                : item === "terminal"
                  ? "Terminal"
                  : "URL"}
          </Button>
        ))}
      </div>
      {pane === "changes" ? changes : null}
      {pane === "files" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-files">
          {!session ? (
            <p className="text-sm text-muted-foreground">Open a thread to edit its files.</p>
          ) : null}
          {session && files.length === 0 ? (
            <p className="text-sm text-muted-foreground">No files in this workspace yet.</p>
          ) : null}
          <ul className="max-h-40 overflow-y-auto text-sm">
            {files.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  className="truncate text-left underline-offset-2 hover:underline"
                  onClick={() => {
                    if (!session) return;
                    setOpenPath(path);
                    void fetchManagedAgentChatWorkspaceFile(session.id, path).then(setEditor);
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
                  })
                    .then(() => setNote(`Saved ${openPath}`))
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
      {pane === "terminal" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-terminal">
          <p className="text-xs text-muted-foreground" data-testid="agent-chat-command-limits">
            Interactive terminal on the console runner. The working directory is this session
            workspace. Run setup and Run checks still record that command&apos;s exit status.
          </p>
          {canRunShell ? null : (
            <p className="text-sm text-muted-foreground" data-testid="agent-chat-shell-admin">
              The terminal is limited to org admins. It runs on the runner, outside the gateway,
              and opening it still requires approval.
            </p>
          )}
          {canRunShell && terminal && !terminal.available ? (
            <p className="text-sm text-muted-foreground" data-testid="agent-chat-terminal-unavailable">
              {terminal.reason ??
                "The terminal is unavailable because the console runner is not reachable."}
            </p>
          ) : null}
          {canRunShell && terminal?.available && terminal.approval !== "allowed" ? (
            <div className="flex flex-col gap-2" data-testid="agent-chat-terminal-approval">
              <p className="text-sm text-muted-foreground">
                Approval is required before the terminal starts. Allow once or reject.
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="agent-chat-terminal-allow"
                  disabled={!session || terminal.approval === "rejected"}
                  onClick={() => {
                    if (!session) return;
                    void decideManagedAgentChatTerminal({
                      sessionId: session.id,
                      decision: "allow-once",
                    })
                      .then(setTerminal)
                      .catch((error: unknown) => {
                        setNote(error instanceof Error ? error.message : "Could not allow terminal");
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
              {terminal.approval === "rejected" ? (
                <p className="text-sm text-muted-foreground">The terminal was rejected.</p>
              ) : null}
            </div>
          ) : null}
          {canRunShell && terminal?.available && terminal.approval === "allowed" && session ? (
            <AgentChatTerminal sessionId={session.id} />
          ) : null}
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="agent-chat-run-setup"
              disabled={!session}
              onClick={() => {
                if (!session) return;
                void runManagedAgentChatWorkspaceCommand({ sessionId: session.id, kind: "setup" })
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
                void runManagedAgentChatWorkspaceCommand({ sessionId: session.id, kind: "check" })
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
            <p className="text-xs text-muted-foreground" data-testid="agent-chat-command-result">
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
        </div>
      ) : null}
      {pane === "preview" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="agent-chat-preview">
          <p className="text-xs text-muted-foreground" data-testid="agent-chat-url-limits">
            Shows an http or https URL you type. It does not start a dev server or list servers this
            thread started.
          </p>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!session || !preview.trim()) return;
              void setManagedAgentChatPreviewUrl({
                sessionId: session.id,
                previewUrl: preview.trim(),
              })
                .then((next) => {
                  onSession(next);
                  setNote(null);
                })
                .catch((error: unknown) => {
                  setNote(error instanceof Error ? error.message : "Could not open preview");
                });
            }}
          >
            <input
              data-testid="agent-chat-preview-url"
              className="h-8 flex-1 rounded-md border bg-background px-2 text-sm"
              value={preview}
              onChange={(event) => setPreviewDraft(event.target.value)}
              placeholder="https://"
            />
            <Button type="submit" size="sm" disabled={!session}>
              Show
            </Button>
          </form>
          {session?.previewUrl ? (
            <iframe
              title="Session preview"
              className="min-h-64 flex-1 rounded-md border bg-background"
              sandbox="allow-scripts allow-same-origin allow-forms"
              src={session.previewUrl}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Enter an http or https URL to show it beside the thread.
            </p>
          )}
        </div>
      ) : null}
      {note ? <p className="px-3 pb-2 text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

"use client";

import Link from "next/link";
import { MoreHorizontalIcon } from "lucide-react";

import { threadListTitle, threadPromptText } from "@/lib/managed/agent-chat-thread-title";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import type { ManagedAgentChatSession, ManagedPairedComputer } from "@/lib/managed/client";
import { cn } from "@/lib/utils";

import { useAgentChatPageModel } from "./model";
import {
  ChangeTree,
  GovernanceSummary,
  QueueTrace,
  ThreadMessage,
  WorkLog,
  relativeThreadTime,
  sessionLabel,
  statusLabel,
} from "./widgets";

const BOARD_STATUS_ORDER: readonly ManagedAgentChatSession["status"][] = [
  "waiting_approval",
  "working",
  "blocked",
  "idle",
  "done",
];

/** A thread's project is its repository, or the project folder on the paired computer. */
function boardProjectName(
  session: ManagedAgentChatSession,
  computers: readonly ManagedPairedComputer[]
): string {
  if (session.repository?.fullName) return session.repository.fullName;
  const projects = computers.find((row) => row.id === session.runnerId)?.capabilities?.projects;
  return projects?.find((row) => row.id === session.projectId)?.name ?? "No project";
}

function boardGroups(
  sessions: readonly ManagedAgentChatSession[],
  computers: readonly ManagedPairedComputer[]
) {
  const projects = new Map<string, ManagedAgentChatSession[]>();
  for (const session of sessions) {
    const name = boardProjectName(session, computers);
    projects.set(name, [...(projects.get(name) ?? []), session]);
  }
  return [...projects].map(([name, rows]) => ({
    name,
    count: rows.length,
    statuses: BOARD_STATUS_ORDER.map((status) => ({
      status,
      rows: rows.filter((session) => session.status === status),
    })).filter((group) => group.rows.length > 0),
  }));
}

export function AgentChatThreadList() {
  const {
    managedSession,
    canRunShell,
    sessions,
    setSessions,
    providers,
    providerId,
    setProviderId,
    modelId,
    setModelId,
    repoFullName,
    setRepoFullName,
    repoRef,
    setRepoRef,
    repoId,
    setRepoId,
    repoChoices,
    setRepoChoices,
    addingRepo,
    setAddingRepo,
    changeAgent,
    setChangeAgent,
    selectedId,
    setSelectedId,
    draft,
    setDraft,
    busy,
    setBusy,
    error,
    setError,
    loading,
    setLoading,
    composingNew,
    setComposingNew,
    openChange,
    setOpenChange,
    checkpointView,
    setCheckpointView,
    diffScope,
    setDiffScope,
    diffLayout,
    setDiffLayout,
    hideWhitespace,
    setHideWhitespace,
    personOnly,
    setPersonOnly,
    scopedChanges,
    changesTruncated,
    changesFallbackNote,
    includeArchived,
    setIncludeArchived,
    guestLinks,
    setGuestLinks,
    guestTtlHours,
    setGuestTtlHours,
    guestShareUrl,
    setGuestShareUrl,
    renamingId,
    setRenamingId,
    renameDraft,
    setRenameDraft,
    sessionQuery,
    setSessionQuery,
    pendingConfirm,
    setPendingConfirm,
    diffComments,
    setDiffComments,
    rerunPrompt,
    setRerunPrompt,
    pane,
    setPane,
    visualReplyPng,
    setVisualReplyPng,
    boardOpen,
    setBoardOpen,
    phoneThreadOpen,
    setPhoneThreadOpen,
    phoneSurface,
    setPhoneSurface,
    selected,
    selectedRunning,
    selectedHostBadge,
    anyRunning,
    anyProviderAvailable,
    selectedProvider,
    boundModelId,
    canSend,
    activity,
    queued,
    turnCheckpoints,
    changes,
    openDiff,
    providerName,
    modelName,
    onRenameSession,
    onArchiveSession,
    onDeleteSession,
    onForkSession,
    onDelegateSession,
    onRevertTurn,
    onSend,
    onStop,
    onDecide,
    modelChoices,
    codingAgentSelected,
    needsRepository,
    repositoryReady,
    threadLocked,
    computers,
    onRequestPullRequest,
  } = useAgentChatPageModel();
  return (
    <aside
      className={cn(
        "flex min-h-[22rem] flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10 min-[1440px]:h-full min-[1440px]:min-h-0 max-md:min-h-0 max-md:flex-1",
        phoneThreadOpen ? "max-md:hidden" : null
      )}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <h2 className="min-w-0 truncate text-sm font-medium">{boardOpen ? "Board" : "Threads"}</h2>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          data-testid="agent-chat-board-toggle"
          onClick={() => setBoardOpen((value) => !value)}
        >
          {boardOpen ? "Threads" : "Board"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="agent-chat-new"
          onClick={() => {
            setComposingNew(true);
            setSelectedId(null);
            setDraft("");
            setChangeAgent(false);
            setPhoneThreadOpen(true);
            setPhoneSurface("chat");
          }}
        >
          New
        </Button>
      </div>
      <label className="block px-3 pb-2 text-xs text-muted-foreground">
        Search threads
        <input
          data-testid="agent-chat-session-search"
          className="mt-1 w-full rounded-md border bg-background px-2 py-1 text-sm text-foreground"
          value={sessionQuery}
          onChange={(event) => setSessionQuery(event.target.value)}
        />
      </label>
      <label className="flex items-center gap-2 px-3 pb-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          className="size-3.5 rounded border"
          data-testid="agent-chat-include-archived"
          checked={includeArchived}
          onChange={(event) => {
            setLoading(true);
            setIncludeArchived(event.target.checked);
          }}
        />
        Show archived
      </label>
      <div
        className="min-h-[14rem] flex-1 overflow-y-auto px-2 pb-2"
        data-testid="agent-chat-thread-scroll"
      >
        {boardOpen ? (
          <div className="flex flex-col gap-3 pt-1" data-testid="agent-chat-board">
            <p className="px-1 text-xs text-muted-foreground" data-testid="agent-chat-board-total">
              {sessions.length} {sessions.length === 1 ? "thread" : "threads"}
            </p>
            {boardGroups(sessions, computers).map((project) => (
              <section key={project.name} data-testid="agent-chat-board-project">
                <h3 className="px-1 text-xs font-medium">
                  {project.name} ({project.count})
                </h3>
                {project.statuses.map(({ status, rows }) => (
                  <div key={status} className="mt-1" data-testid="agent-chat-board-status">
                    <h4 className="px-1 text-xs text-muted-foreground">
                      {statusLabel(status)} ({rows.length})
                    </h4>
                    <ul>
                      {rows.map((session) => (
                        <li key={session.id}>
                          <button
                            type="button"
                            className="min-h-11 w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                            data-testid={`agent-chat-board-thread-${session.id}`}
                            onClick={() => {
                              setSelectedId(session.id);
                              setComposingNew(false);
                              setBoardOpen(false);
                              setPhoneThreadOpen(true);
                              setPhoneSurface("chat");
                            }}
                          >
                            <span className="block truncate" title={threadPromptText(session)}>
                              {threadListTitle(session, sessions)}
                            </span>
                            {session.hostLabel || session.lastCommandResult ? (
                              <span className="block truncate text-xs text-muted-foreground">
                                {[
                                  session.hostLabel,
                                  session.lastCommandResult
                                    ? `${session.lastCommandResult.kind} ${
                                        session.lastCommandResult.passed ? "passed" : "failed"
                                      }`
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            ))}
          </div>
        ) : loading ? (
          <p className="px-2 py-6 text-sm text-muted-foreground">Loading threads</p>
        ) : error && sessions.length === 0 ? null : sessions.length === 0 ? (
          <Empty className="border-0 p-4" data-testid="agent-chat-empty">
            <EmptyHeader>
              <EmptyTitle>No threads yet</EmptyTitle>
              <EmptyDescription>
                {anyProviderAvailable
                  ? "Choose New to start one."
                  : "Add a model key or connect a computer to start."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col gap-1">
            {sessions
              .filter((session) => {
                const q = sessionQuery.trim().toLowerCase();
                if (!q) return true;
                return (
                  session.title.toLowerCase().includes(q) ||
                  threadListTitle(session, sessions).toLowerCase().includes(q) ||
                  session.id.toLowerCase().includes(q) ||
                  (session.messages ?? []).some((message) => message.text.toLowerCase().includes(q))
                );
              })
              .map((session) => (
                <li key={session.id} className="group relative">
                  {renamingId === session.id ? (
                    <form
                      className="flex flex-col gap-1 rounded-lg bg-muted px-2.5 py-2"
                      data-testid={`agent-chat-rename-form-${session.id}`}
                      onSubmit={(event) => {
                        event.preventDefault();
                        void onRenameSession(session, renameDraft);
                      }}
                    >
                      <input
                        autoFocus
                        className="w-full rounded-md border bg-background px-2 py-1 text-sm"
                        data-testid={`agent-chat-rename-input-${session.id}`}
                        value={renameDraft}
                        maxLength={120}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            setRenamingId(null);
                            setRenameDraft("");
                          }
                        }}
                      />
                      <div className="flex gap-1">
                        <Button type="submit" size="sm" disabled={busy || !renameDraft.trim()}>
                          Save
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setRenamingId(null);
                            setRenameDraft("");
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <div
                      className={cn(
                        "flex items-start gap-1 rounded-lg",
                        selected?.id === session.id ? "bg-muted" : "hover:bg-muted/60"
                      )}
                    >
                      <button
                        type="button"
                        data-testid={`agent-chat-session-${session.id}`}
                        onClick={() => {
                          setComposingNew(false);
                          setChangeAgent(false);
                          setSelectedId(session.id);
                          if (session.providerId) setProviderId(session.providerId);
                          if (session.modelId) setModelId(session.modelId);
                          setPhoneThreadOpen(true);
                          setPhoneSurface("chat");
                        }}
                        className="min-h-11 min-w-0 flex-1 px-2.5 py-2 text-left"
                        title={threadPromptText(session)}
                      >
                        <p className="truncate text-sm font-medium">
                          {threadListTitle(session, sessions)}
                          {session.archivedAt ? (
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              (archived)
                            </span>
                          ) : null}
                        </p>
                        <p
                          className="mt-0.5 truncate text-xs text-muted-foreground"
                          data-testid={`agent-chat-session-label-${session.id}`}
                        >
                          {sessionLabel(session)}
                          {session.parentSessionId ? " · child thread" : ""}
                        </p>
                        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span
                            className={cn(
                              "rounded-full px-1.5 py-0.5 font-medium",
                              session.status === "waiting_approval" &&
                                "bg-amber-100 text-amber-900",
                              session.status === "blocked" && "bg-rose-100 text-rose-800",
                              session.status === "working" && "bg-sky-100 text-sky-800",
                              session.status === "done" && "bg-emerald-100 text-emerald-800",
                              session.status === "idle" && "bg-slate-100 text-slate-700"
                            )}
                          >
                            {statusLabel(session.status)}
                          </span>
                          <span>{relativeThreadTime(session.updatedAt)}</span>
                        </p>
                      </button>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          type="button"
                          className={cn(
                            buttonVariants({ variant: "ghost", size: "icon-sm" }),
                            "mt-1 mr-1 shrink-0 opacity-70 group-hover:opacity-100"
                          )}
                          data-testid={`agent-chat-session-menu-${session.id}`}
                          aria-label="Thread actions"
                          disabled={busy}
                        >
                          <MoreHorizontalIcon className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                          <DropdownMenuItem
                            data-testid={`agent-chat-rename-${session.id}`}
                            onClick={() => {
                              setRenamingId(session.id);
                              setRenameDraft(session.title);
                            }}
                          >
                            Rename
                          </DropdownMenuItem>
                          {session.repository && !session.parentSessionId ? (
                            <DropdownMenuItem
                              data-testid={`agent-chat-delegate-${session.id}`}
                              onClick={() => {
                                void onDelegateSession(session);
                              }}
                            >
                              Start child thread
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            data-testid={`agent-chat-fork-${session.id}`}
                            onClick={() => {
                              void onForkSession(session);
                            }}
                          >
                            Fork
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-testid={`agent-chat-handoff-${session.id}`}
                            onClick={() => {
                              void onForkSession(session, true);
                            }}
                          >
                            Copy for another agent
                          </DropdownMenuItem>
                          {!session.archivedAt ? (
                            <DropdownMenuItem
                              data-testid={`agent-chat-archive-${session.id}`}
                              onClick={() => {
                                void onArchiveSession(session);
                              }}
                            >
                              Archive
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            data-testid={`agent-chat-delete-${session.id}`}
                            className="text-destructive focus:text-destructive"
                            onClick={() => {
                              void onDeleteSession(session);
                            }}
                          >
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  )}
                </li>
              ))}
          </ul>
        )}
      </div>
      <p className="border-t px-3 py-2 text-xs text-muted-foreground">
        Computers, schedules, and repository commands are on{" "}
        <Link href="/agent-chat/setup" className="text-sky-700 hover:underline">
          Agent Chat setup
        </Link>
        .
      </p>
    </aside>
  );
}

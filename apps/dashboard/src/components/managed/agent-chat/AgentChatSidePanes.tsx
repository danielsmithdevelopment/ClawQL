"use client";

import Link from "next/link";

import { AgentChatWorkspacePane } from "@/components/managed/AgentChatWorkspacePane";
import { sortAgentChatSessionsByAttention } from "@/lib/managed/live/agent-chat-attention";
import { Button } from "@/components/ui/button";
import type { AgentChatDiffLayout } from "@/lib/managed/agent-chat-diff-view";
import type { ManagedAgentChatDiffScope } from "@/lib/managed/client";
import { cn } from "@/lib/utils";

import { useAgentChatPageModel } from "./model";
import {
  ChangeDiff,
  ChangeTree,
  GovernanceSummary,
  QueueTrace,
  ThreadMessage,
  WorkLog,
  relativeThreadTime,
  sessionLabel,
  statusLabel,
} from "./widgets";

export function AgentChatSidePanes() {
  const {
    managedSession,
    canRunShell,
    hostExecution,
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
  const selectedRunner =
    !hostExecution && selected?.runnerId
      ? (computers.find((row) => row.id === selected.runnerId) ?? null)
      : null;
  return (
    <aside
      className={cn(
        "flex min-h-[22rem] flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10 min-[1440px]:min-h-0 max-md:min-h-0 max-md:flex-1",
        phoneThreadOpen && phoneSurface === "workspace" ? null : "max-md:hidden"
      )}
      data-testid="agent-chat-changes"
    >
      <AgentChatWorkspacePane
        session={selected}
        canRunShell={canRunShell}
        hostExecution={hostExecution}
        runner={selectedRunner}
        pane={pane}
        onPane={setPane}
        onSession={(session) => {
          setSessions((prev) =>
            sortAgentChatSessionsByAttention([
              session,
              ...prev.filter((row) => row.id !== session.id),
            ])
          );
        }}
        onVisualReply={(draft, pngBase64) => {
          setDraft((prev) => `${prev}${prev ? "\n\n" : ""}${draft}`);
          setVisualReplyPng(pngBase64);
        }}
        changes={
          <>
            <div className="border-b px-3 py-2.5">
              <h2 className="text-sm font-medium">Changes</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Files this thread changed in its workspace.
              </p>
              {selected?.lastCommandResult ? (
                <p
                  className="mt-1 text-xs text-muted-foreground"
                  data-testid="agent-chat-last-command"
                >
                  Last {selected.lastCommandResult.kind} command{" "}
                  {selected.lastCommandResult.passed ? "passed" : "failed"}
                  {selected.lastCommandResult.exitCode !== null
                    ? ` · exit ${selected.lastCommandResult.exitCode}`
                    : ""}
                  . A finished turn is not a check pass.
                </p>
              ) : null}
              {changesTruncated ? (
                <p
                  className="mt-1 text-xs text-muted-foreground"
                  data-testid="agent-chat-changes-truncated"
                >
                  Change list hit the display cap. Later files are omitted.
                </p>
              ) : null}
              {changesFallbackNote ? (
                <p
                  className="mt-1 text-xs text-muted-foreground"
                  data-testid="agent-chat-changes-fallback"
                >
                  {changesFallbackNote}
                </p>
              ) : null}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    busy ||
                    !selected ||
                    selected.status === "working" ||
                    selected.status === "waiting_approval" ||
                    Boolean(selected.pullRequest?.url)
                  }
                  data-testid="agent-chat-open-pr"
                  onClick={() => void onRequestPullRequest()}
                >
                  Open pull request
                </Button>
              </div>
              {selected?.pullRequest?.url ? (
                <div
                  className="mt-2 space-y-1 rounded-md border px-2 py-2 text-xs"
                  data-testid="agent-chat-pr-panel"
                >
                  <a
                    href={selected.pullRequest.url}
                    className="font-medium text-sky-700 hover:underline"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {selected.pullRequest.title || selected.pullRequest.url}
                  </a>
                  <p className="text-muted-foreground">
                    {selected.pullRequest.branch} → {selected.pullRequest.base}
                  </p>
                  <p data-testid="agent-chat-pr-checks">
                    {selected.pullRequest.checks?.conclusion === "success" &&
                    selected.pullRequest.checks.source === "github"
                      ? "GitHub checks: passed"
                      : selected.pullRequest.checks?.conclusion === "failure"
                        ? `GitHub checks: failed (${selected.pullRequest.checks.failed.join(", ") || "unnamed"})`
                        : selected.pullRequest.checks?.conclusion === "pending"
                          ? "GitHub checks: pending"
                          : selected.pullRequest.checks?.conclusion === "unread"
                            ? selected.pullRequest.checks.detail || "Checks could not be read"
                            : "GitHub checks: not read yet. The console polls GitHub; this is not a webhook."}
                  </p>
                  {selected.pullRequest.reviewers.length > 0 ? (
                    <p data-testid="agent-chat-pr-reviewers">
                      Reviewers: {selected.pullRequest.reviewers.join(", ")}
                    </p>
                  ) : (
                    <p className="text-muted-foreground">No reviewers listed yet.</p>
                  )}
                  {selected.pullRequest.comments.length > 0 ? (
                    <ul className="space-y-1" data-testid="agent-chat-pr-comments">
                      {selected.pullRequest.comments.map((comment, index) => (
                        <li key={`${comment.author}-${index}`}>
                          <span className="font-medium">{comment.author || "comment"}:</span>{" "}
                          {comment.body}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              <div className="mt-2 flex flex-col gap-2" data-testid="agent-chat-diff-modes">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <span>Scope</span>
                  <select
                    data-testid="agent-chat-diff-scope"
                    className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                    value={diffScope}
                    onChange={(event) =>
                      setDiffScope(event.target.value as ManagedAgentChatDiffScope)
                    }
                  >
                    <option value="turn">Per turn</option>
                    <option value="branch">Whole branch</option>
                    <option value="unstaged">Unstaged</option>
                  </select>
                </label>
                {diffScope === "turn" && turnCheckpoints.length > 0 ? (
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <span>Turn</span>
                    <select
                      data-testid="agent-chat-checkpoint-select"
                      className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                      value={checkpointView}
                      onChange={(event) => {
                        const value = event.target.value;
                        setCheckpointView(value === "latest" ? "latest" : value);
                      }}
                    >
                      <option value="latest">Latest turn</option>
                      {turnCheckpoints.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <span>Layout</span>
                  <select
                    data-testid="agent-chat-diff-layout"
                    className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                    value={diffLayout}
                    onChange={(event) => setDiffLayout(event.target.value as AgentChatDiffLayout)}
                  >
                    <option value="unified">Unified</option>
                    <option value="split">Split</option>
                  </select>
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    data-testid="agent-chat-diff-hide-whitespace"
                    checked={hideWhitespace}
                    onChange={(event) => setHideWhitespace(event.target.checked)}
                  />
                  Hide whitespace
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    data-testid="agent-chat-diff-person-only"
                    checked={personOnly}
                    onChange={(event) => setPersonOnly(event.target.checked)}
                  />
                  Person edits only
                </label>
                {(checkpointView !== "latest" || Boolean(selected?.checkpointRef?.trim())) &&
                !selectedRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="agent-chat-revert-turn"
                    disabled={busy}
                    onClick={() => void onRevertTurn()}
                  >
                    Rewind to here
                  </Button>
                ) : null}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {changes.length === 0 ? (
                <p className="px-2 py-4 text-sm text-muted-foreground">
                  No file changes recorded for this thread yet.
                </p>
              ) : (
                <ChangeTree
                  changes={changes}
                  openPath={openDiff?.path ?? null}
                  onOpen={setOpenChange}
                />
              )}
              {openDiff ? <ChangeDiff change={openDiff} layout={diffLayout} /> : null}
              {openDiff ? (
                <label className="mt-2 block px-2 text-xs text-muted-foreground">
                  Comment on {openDiff.path}
                  <textarea
                    data-testid="agent-chat-diff-comment"
                    className="mt-1 w-full rounded-md border bg-background px-2 py-1 text-sm text-foreground"
                    rows={2}
                    value={diffComments[openDiff.path] ?? ""}
                    onChange={(event) =>
                      setDiffComments((prev) => ({
                        ...prev,
                        [openDiff.path]: event.target.value,
                      }))
                    }
                  />
                </label>
              ) : null}
            </div>
          </>
        }
      />
      <p
        className="border-t px-3 py-2 text-xs text-muted-foreground"
        data-testid="agent-chat-setup-note"
      >
        Setup, check, and start commands, include paths, MCP servers, and skills are stored on{" "}
        <Link href="/agent-chat/setup" className="text-sky-700 hover:underline">
          Agent Chat setup
        </Link>
        . They are never read from the checkout.
      </p>
    </aside>
  );
}

"use client";

import Link from "next/link";

import { Button } from "@/components/ui/button";
import { memorySourceHref } from "@/lib/managed/agent-chat-sources-view";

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

export function AgentChatDialogs() {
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
    onRequestPullRequest,
    saveMemoryDraft,
    setSaveMemoryDraft,
    savedMemoryNotice,
    setSavedMemoryNotice,
    onConfirmSaveToMemory,
  } = useAgentChatPageModel();
  return (
    <>
      {pendingConfirm ? (
        <div
          className="mb-2 flex shrink-0 flex-col gap-2 rounded-lg border px-3 py-2 text-sm"
          data-testid="agent-chat-confirm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span>{pendingConfirm.message}</span>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                const target = sessions.find((row) => row.id === pendingConfirm.sessionId);
                if (!target) return;
                if (pendingConfirm.kind === "archive") void onArchiveSession(target);
                if (pendingConfirm.kind === "delete") void onDeleteSession(target);
                if (pendingConfirm.kind === "revert") void onRevertTurn();
              }}
            >
              Confirm
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setPendingConfirm(null)}
            >
              Cancel
            </Button>
          </div>
          {pendingConfirm.warning ? (
            <p
              className="text-xs text-amber-600 dark:text-amber-400"
              data-testid="agent-chat-confirm-warning"
            >
              {pendingConfirm.warning}
            </p>
          ) : null}
          {pendingConfirm.files && pendingConfirm.files.length > 0 ? (
            <ul
              className="max-h-36 list-disc overflow-y-auto pl-5 text-xs text-muted-foreground"
              data-testid="agent-chat-confirm-files"
            >
              {pendingConfirm.files.slice(0, 25).map((item) => (
                <li key={`${item.action}:${item.path}`}>
                  <span className="font-mono">{item.path}</span> ({item.action})
                </li>
              ))}
              {pendingConfirm.files.length > 25 ? (
                <li>…and {pendingConfirm.files.length - 25} more</li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}
      {rerunPrompt ? (
        <div
          className="mb-2 flex shrink-0 flex-wrap items-center gap-2 text-sm"
          data-testid="agent-chat-rerun"
        >
          <span>Turn reverted. Re-run the last prompt?</span>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setDraft(rerunPrompt);
              setRerunPrompt(null);
            }}
          >
            Put prompt back in composer
          </Button>
        </div>
      ) : null}
      {saveMemoryDraft ? (
        <div
          className="mb-2 flex shrink-0 flex-col gap-2 rounded-lg border bg-background p-3 text-sm"
          data-testid="agent-chat-save-memory-dialog"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium">Save to memory</p>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setSaveMemoryDraft(null)}
            >
              Cancel
            </Button>
          </div>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Title
            <input
              type="text"
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={saveMemoryDraft.title}
              data-testid="agent-chat-save-memory-title"
              onChange={(event) =>
                setSaveMemoryDraft((prev) => (prev ? { ...prev, title: event.target.value } : null))
              }
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Note text
            <textarea
              rows={5}
              className="rounded-md border bg-background p-2 text-sm text-foreground"
              value={saveMemoryDraft.content}
              data-testid="agent-chat-save-memory-content"
              onChange={(event) =>
                setSaveMemoryDraft((prev) =>
                  prev ? { ...prev, content: event.target.value } : null
                )
              }
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Who can see it
              <select
                className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
                value={saveMemoryDraft.visibility}
                data-testid="agent-chat-save-memory-visibility"
                onChange={(event) =>
                  setSaveMemoryDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          visibility: event.target.value === "org" ? "org" : "private",
                        }
                      : null
                  )
                }
              >
                <option value="private">Only me</option>
                <option value="org">Everyone in the company</option>
              </select>
            </label>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setSaveMemoryDraft(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  busy ||
                  saveMemoryDraft.title.trim().length === 0 ||
                  saveMemoryDraft.content.trim().length === 0
                }
                data-testid="agent-chat-save-memory-submit"
                onClick={() => void onConfirmSaveToMemory()}
              >
                Save note
              </Button>
            </div>
          </div>
          {saveMemoryDraft.localOnly ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="agent-chat-save-memory-local-only-note"
            >
              This thread used local-only document text, so the saved note will be labeled{" "}
              <code>data:local-only</code>.
            </p>
          ) : null}
        </div>
      ) : null}
      {savedMemoryNotice ? (
        <div
          className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
          data-testid="agent-chat-saved-memory-notice"
        >
          <span>
            Saved &ldquo;{savedMemoryNotice.title}&rdquo; to Ontologiql memory.{" "}
            <Link
              href={memorySourceHref({ notePath: savedMemoryNotice.path, page: null })}
              className="text-sky-700 hover:underline"
            >
              Open note
            </Link>
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setSavedMemoryNotice(null)}
          >
            Dismiss
          </Button>
        </div>
      ) : null}
    </>
  );
}

"use client";

import { Button } from "@/components/ui/button";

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
  } = useAgentChatPageModel();
  return (
    <>
      {pendingConfirm ? (
        <div
          className="mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
          data-testid="agent-chat-confirm"
        >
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
          <Button type="button" size="sm" variant="outline" onClick={() => setPendingConfirm(null)}>
            Cancel
          </Button>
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
    </>
  );
}

"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ShieldIcon } from "lucide-react";

import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import {
  createInitialChatAutoScrollState,
  reduceChatAutoScrollOnScroll,
  resumeChatAutoScroll,
} from "@/lib/managed/chat-auto-scroll";
import { threadDisplayTitle, threadPromptText } from "@/lib/managed/agent-chat-thread-title";
import { formatAgentChatHostBadge } from "@/lib/managed/agent-chat-host-view";
import { isHighTierAgentChatPermission } from "@/lib/managed/agent-chat-high-tier";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import {
  createManagedAgentChatGuestLink,
  fetchManagedAgentChatGuestLinks,
  revokeManagedAgentChatGuestLink,
} from "@/lib/managed/client";

import { useAgentChatPageModel } from "./model";
import {
  ChangeTree,
  GovernanceSummary,
  PullRequestApprovalDetails,
  QueueTrace,
  ThreadMessage,
  WorkLog,
  relativeThreadTime,
  sessionLabel,
  statusLabel,
} from "./widgets";

export function AgentChatMessageList() {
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
    partialReply,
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
    onAcceptGitConfig,
    modelChoices,
    codingAgentSelected,
    needsRepository,
    repositoryReady,
    threadLocked,
    onRequestPullRequest,
    onToggleMemory,
    onOpenSaveToMemory,
  } = useAgentChatPageModel();
  const [stickyState, setStickyState] = useState<{
    sessionId: string | null;
    follow: boolean;
  }>({ sessionId: selected?.id ?? null, follow: true });
  const stickyFollow = stickyState.sessionId === (selected?.id ?? null) ? stickyState.follow : true;
  const setStickyFollow = (follow: boolean) => {
    setStickyState({ sessionId: selected?.id ?? null, follow });
  };
  const scrollStateRef = useRef(createInitialChatAutoScrollState());
  const userScrollActiveRef = useRef(false);

  useEffect(() => {
    scrollStateRef.current = createInitialChatAutoScrollState();
    userScrollActiveRef.current = false;
  }, [selected?.id]);

  return (
    <>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        data-testid="agent-chat-transcript"
      >
        {loading && !selected ? (
          <div className="p-4">
            <PageLoadingState label="Loading conversation…" testId="agent-chat-loading" />
          </div>
        ) : !selected && error && providers.length === 0 ? null : !selected ? (
          <Empty className="flex-1 border-0" data-testid="agent-chat-start">
            <EmptyHeader>
              <EmptyTitle>
                {anyProviderAvailable ? "Start a thread" : "No agent available"}
              </EmptyTitle>
              <EmptyDescription>
                {anyProviderAvailable
                  ? /admin|owner|billing|manager/i.test(managedSession.role)
                    ? "Choose a provider and model, then send. Add a model key to chat, or connect a computer to run a coding agent."
                    : "Your organization already has a model key — type a message below to start chatting right away."
                  : "Add a model key to chat with a cloud model, or connect a computer to run a coding agent."}
              </EmptyDescription>
            </EmptyHeader>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {!anyProviderAvailable || /admin|owner|billing|manager/i.test(managedSession.role) ? (
                <Link
                  href="/connections"
                  className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
                  data-testid="agent-chat-add-model-key"
                >
                  Add a model key
                </Link>
              ) : null}
              <Link
                href="/agent-chat/setup"
                className="inline-flex min-h-11 items-center rounded-md border px-4 text-sm font-medium"
                data-testid="agent-chat-connect-computer-choice"
                onClick={() => {
                  document
                    .querySelector("[data-testid='agent-chat-connect-computer']")
                    ?.scrollIntoView({ behavior: "smooth", block: "center" });
                }}
              >
                Connect a computer
              </Link>
            </div>
          </Empty>
        ) : (
          <>
            <div className="flex items-start justify-between gap-3 border-b px-4 py-2.5">
              <div className="min-w-0">
                <p
                  className="truncate text-sm font-medium"
                  data-testid="agent-chat-thread-title"
                  title={threadPromptText(selected)}
                >
                  {threadDisplayTitle(selected)}
                </p>
                <p
                  className="mt-0.5 truncate text-xs text-muted-foreground"
                  data-testid="agent-chat-thread-label"
                >
                  {sessionLabel(selected)}
                  {selected.updatedAt ? ` · ${relativeThreadTime(selected.updatedAt)}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <label
                  className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
                  data-testid="agent-chat-memory-toggle-label"
                >
                  <input
                    type="checkbox"
                    checked={selected.memoryEnabled !== false}
                    disabled={busy}
                    data-testid="agent-chat-memory-toggle"
                    onChange={(event) => void onToggleMemory(event.target.checked)}
                  />
                  <span>Memory</span>
                </label>
                <Badge variant="outline">{statusLabel(selected.status)}</Badge>
              </div>
            </div>
            {selected.repository ||
            selected.workspaceLabel ||
            selectedHostBadge ||
            selected.parentSessionId ||
            sessions.some((row) => row.parentSessionId === selected.id) ? (
              <div className="flex flex-wrap gap-x-3 gap-y-1 border-b px-4 py-1.5 text-xs text-muted-foreground">
                {selected.repository ? (
                  <p data-testid="agent-chat-repository">
                    {selected.repository.fullName}@{selected.repository.ref}
                    {selected.repository.headSha
                      ? ` · ${selected.repository.headSha.slice(0, 7)}`
                      : ""}
                    {selected.repository.materialization
                      ? ` · ${selected.repository.materialization}`
                      : ""}
                    {selected.repository.refreshNote ? ` · ${selected.repository.refreshNote}` : ""}
                    {selected.repository.teardownNote
                      ? ` · ${selected.repository.teardownNote}`
                      : ""}
                  </p>
                ) : selected.workspaceLabel ? (
                  <p data-testid="agent-chat-workspace">Workspace {selected.workspaceLabel}</p>
                ) : null}
                {selectedHostBadge ? (
                  <p data-testid="agent-chat-host">{selectedHostBadge}</p>
                ) : null}
                {selected.parentSessionId ? (
                  <p data-testid="agent-chat-parent-link">
                    Child of {selected.parentSessionId}. Repository stays{" "}
                    {selected.repository?.fullName ?? "unbound"}. Approval remains required.
                  </p>
                ) : null}
                {sessions.filter((row) => row.parentSessionId === selected.id).length > 0 ? (
                  <p data-testid="agent-chat-child-list">
                    Child threads:{" "}
                    {sessions
                      .filter((row) => row.parentSessionId === selected.id)
                      .map((row) => row.id)
                      .join(", ")}
                  </p>
                ) : null}
              </div>
            ) : null}
            <p
              className="border-b px-4 py-1.5 text-xs text-muted-foreground"
              data-testid="agent-chat-child-limits"
            >
              A person or the parent agent can start a child. Copy for another agent does not send
              the work to another agent. A child cannot start another child, and one parent can have
              at most 8 live children.
            </p>
            <GovernanceSummary session={selected} />
            <details className="border-b px-4 py-1.5" data-testid="agent-chat-guest-links">
              <summary className="cursor-pointer text-xs text-muted-foreground">Guest link</summary>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <p
                  className="w-full text-xs text-muted-foreground"
                  data-testid="agent-chat-guest-warning"
                >
                  Anyone with this link can read the whole conversation until it expires.
                  {selected.usedPrivateNote
                    ? " This thread used a private note or document, so it cannot be shared by guest link."
                    : ""}
                </p>
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  Expiry
                  <select
                    className="h-7 rounded-md border bg-background px-2 text-xs text-foreground"
                    value={guestTtlHours}
                    onChange={(event) => setGuestTtlHours(event.target.value)}
                    data-testid="agent-chat-guest-ttl"
                  >
                    <option value="1">1 hour</option>
                    <option value="24">24 hours</option>
                    <option value="168">7 days</option>
                  </select>
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="agent-chat-guest-create"
                  onClick={() => {
                    void (async () => {
                      setBusy(true);
                      setError(null);
                      try {
                        const created = await createManagedAgentChatGuestLink({
                          sessionId: selected.id,
                          ttlHours: Number(guestTtlHours) || 24,
                        });
                        const url = `${window.location.origin}${created.path}`;
                        setGuestShareUrl(url);
                        const listed = await fetchManagedAgentChatGuestLinks(selected.id);
                        setGuestLinks(listed.links ?? []);
                        try {
                          await navigator.clipboard.writeText(url);
                        } catch {
                          // Clipboard can be unavailable; the URL stays visible.
                        }
                      } catch (err) {
                        setError(
                          err instanceof Error ? err.message : "Could not create a guest link"
                        );
                      } finally {
                        setBusy(false);
                      }
                    })();
                  }}
                >
                  Create read-only link
                </Button>
                {guestLinks
                  .filter((link) => link.status === "active")
                  .map((link) => (
                    <Button
                      key={link.linkId}
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      data-testid={`agent-chat-guest-revoke-${link.linkId}`}
                      onClick={() => {
                        void (async () => {
                          setBusy(true);
                          setError(null);
                          try {
                            await revokeManagedAgentChatGuestLink({
                              sessionId: selected.id,
                              linkId: link.linkId,
                            });
                            const listed = await fetchManagedAgentChatGuestLinks(selected.id);
                            setGuestLinks(listed.links ?? []);
                            setGuestShareUrl(null);
                          } catch (err) {
                            setError(
                              err instanceof Error ? err.message : "Could not revoke the guest link"
                            );
                          } finally {
                            setBusy(false);
                          }
                        })();
                      }}
                    >
                      Revoke {link.linkId.slice(-6)}
                    </Button>
                  ))}
                {guestShareUrl ? (
                  <p
                    className="w-full truncate text-xs text-muted-foreground"
                    data-testid="agent-chat-guest-url"
                  >
                    {guestShareUrl}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Scoped, expiring, read-only. Cannot send or decide.
                  </p>
                )}
              </div>
            </details>
            <MessageScrollerProvider autoScroll={stickyFollow} defaultScrollPosition="end">
              <MessageScroller className="h-auto min-h-0 flex-1">
                <MessageScrollerViewport
                  className="px-4 py-5"
                  data-testid="agent-chat-scroll-viewport"
                  data-following-bottom={stickyFollow ? "true" : "false"}
                  onPointerDown={() => {
                    userScrollActiveRef.current = true;
                  }}
                  onWheel={() => {
                    userScrollActiveRef.current = true;
                  }}
                  onTouchMove={() => {
                    userScrollActiveRef.current = true;
                  }}
                  onScroll={(event) => {
                    const el = event.currentTarget;
                    const next = reduceChatAutoScrollOnScroll(
                      scrollStateRef.current,
                      {
                        scrollTop: el.scrollTop,
                        scrollHeight: el.scrollHeight,
                        clientHeight: el.clientHeight,
                      },
                      { userInitiated: userScrollActiveRef.current }
                    );
                    scrollStateRef.current = next;
                    userScrollActiveRef.current = false;
                    if (next.followingBottom !== stickyFollow) {
                      setStickyFollow(next.followingBottom);
                    }
                  }}
                >
                  <MessageScrollerContent className="gap-5">
                    {selected.messages.map((message) => (
                      <MessageScrollerItem
                        key={message.id}
                        messageId={message.id}
                        scrollAnchor={message.role === "operator"}
                      >
                        <ThreadMessage
                          message={message}
                          agentLabel={sessionLabel(selected)}
                          onSaveToMemory={message.role === "agent" ? onOpenSaveToMemory : undefined}
                        />
                      </MessageScrollerItem>
                    ))}
                    {partialReply ? (
                      <MessageScrollerItem messageId={`${selected.id}-partial`}>
                        <ThreadMessage
                          message={{
                            id: `${selected.id}-partial`,
                            role: "agent",
                            text: partialReply,
                            at: selected.updatedAt,
                          }}
                          agentLabel={sessionLabel(selected)}
                        />
                      </MessageScrollerItem>
                    ) : null}
                    {activity.length > 0 || selectedRunning ? (
                      <MessageScrollerItem messageId={`${selected.id}-work-log`}>
                        <WorkLog activity={activity} running={selectedRunning} />
                      </MessageScrollerItem>
                    ) : null}
                    {queued.length > 0 ? (
                      <MessageScrollerItem messageId={`${selected.id}-queue`}>
                        <QueueTrace queued={queued} />
                      </MessageScrollerItem>
                    ) : null}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton
                  className="bottom-3"
                  onClick={() => {
                    const viewport = document.querySelector<HTMLElement>(
                      "[data-testid='agent-chat-scroll-viewport']"
                    );
                    if (viewport) {
                      scrollStateRef.current = resumeChatAutoScroll({
                        scrollTop: viewport.scrollTop,
                        scrollHeight: viewport.scrollHeight,
                        clientHeight: viewport.clientHeight,
                      });
                    }
                    setStickyFollow(true);
                  }}
                />
              </MessageScroller>
            </MessageScrollerProvider>
          </>
        )}
      </div>

      {selected
        ? sessions
            .filter((row) => row.parentSessionId === selected.id && row.pendingPermission)
            .map((child) => (
              <Item
                key={child.id}
                variant="outline"
                className="mx-3 mb-2"
                data-testid={`agent-chat-child-permission-${child.id}`}
              >
                <ItemMedia>
                  <ShieldIcon />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>Child permission requested</ItemTitle>
                  <ItemDescription>
                    {child.pendingPermission?.prompt} · parent {selected.id} · child {child.id}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => void onDecide("allow-once", child)}
                  >
                    Allow once
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onDecide("reject-once", child)}
                  >
                    Reject
                  </Button>
                </ItemActions>
              </Item>
            ))
        : null}

      {selected?.pendingGitConfigChange ? (
        <Item
          variant="outline"
          className="mx-3 mb-2 border-amber-300 bg-amber-50"
          data-testid="agent-chat-git-config-change"
        >
          <ItemMedia>
            <ShieldIcon />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Git config changed</ItemTitle>
            <ItemDescription>
              Local git config changed since this thread started. Keeping the last known change list
              until the thread owner accepts the update.
            </ItemDescription>
            {selected.pendingGitConfigChange.changedSettings.length > 0 ? (
              <ul className="mt-1.5 space-y-1 text-xs" data-testid="agent-chat-git-config-settings">
                {selected.pendingGitConfigChange.changedSettings.map((setting) => (
                  <li key={setting.key} className="font-mono break-all">
                    <span className="font-semibold">{setting.key}</span>:{" "}
                    <span>{setting.before === null ? "(unset)" : setting.before}</span>
                    {" -> "}
                    <span>{setting.after === null ? "(removed)" : setting.after}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="agent-chat-accept-git-config"
              onClick={() => void onAcceptGitConfig()}
            >
              Accept git config change
            </Button>
          </ItemActions>
        </Item>
      ) : null}

      {selected?.pendingPermission ? (
        <Item
          variant="outline"
          className="mx-3 mb-2 border-amber-300 bg-amber-50"
          data-testid="agent-chat-permission"
        >
          <ItemMedia>
            <ShieldIcon />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {selected.pendingPermission.delivery === "sent"
                ? "Decision sent"
                : "Permission requested"}
            </ItemTitle>
            <ItemDescription>
              {selected.pendingPermission.delivery === "sent"
                ? "The decision was sent to your computer."
                : selected.pendingPermission.prompt}
            </ItemDescription>
            {selected.pendingPermission.delivery === "sent" ? null : (
              <PullRequestApprovalDetails
                argumentsJson={selected.pendingPermission.argumentsJson}
              />
            )}
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              size="sm"
              disabled={busy || selected.pendingPermission.delivery === "sent"}
              data-testid="agent-chat-allow-once"
              onClick={() => void onDecide("allow-once")}
            >
              {isHighTierAgentChatPermission({
                prompt: selected.pendingPermission.prompt,
                argumentsJson: selected.pendingPermission.argumentsJson,
              })
                ? "Allow once with passkey"
                : "Allow once"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || selected.pendingPermission.delivery === "sent"}
              data-testid="agent-chat-reject"
              onClick={() => void onDecide("reject-once")}
            >
              Reject
            </Button>
            <Link href="/review" className="text-sm text-sky-700 hover:underline">
              Open Review
            </Link>
          </ItemActions>
        </Item>
      ) : null}

      {error ? (
        <div className="px-3 pb-2">
          <PageErrorState
            title="Agent Chat error"
            detail={formatActionableError(error)}
            nextStep="Check your connection or computer status, then try again."
            onRetry={() => setError(null)}
            testId="agent-chat-error"
            className="mb-0"
          />
        </div>
      ) : null}
    </>
  );
}

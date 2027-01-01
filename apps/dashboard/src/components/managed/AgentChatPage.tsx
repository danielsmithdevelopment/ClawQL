"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  ShieldIcon,
  WrenchIcon,
} from "lucide-react";

import { notifyManagedReviewChanged } from "@/components/managed/ManagedSidebar";
import { AgentChatWorkspacePane } from "@/components/managed/AgentChatWorkspacePane";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  auditEntryHref,
  governanceSummaryFromSession,
  policyBadgeLabel,
  ruleHref,
  taintAlertCopy,
} from "@/lib/managed/agent-chat-governance-view";
import { isHighTierAgentChatPermission } from "@/lib/managed/agent-chat-high-tier";
import { formatAgentChatHostBadge } from "@/lib/managed/agent-chat-host-view";
import { OPENCLAW_MCP_SELECTION_NOTE } from "@/lib/managed/agent-chat-openclaw-mcp";
import { sortAgentChatSessionsByAttention } from "@/lib/managed/live/agent-chat-attention";
import {
  mergeAgentChatSessionsAfterListRefresh,
  shouldReloadSelectedAgentChatThread,
  startAgentChatThreadListRefresh,
} from "@/lib/managed/agent-chat-live-refresh";
import { completeBrowserLocalHandoff } from "@/lib/managed/agent-chat-local-complete";
import { useAgentChatStream } from "@/components/managed/agent-chat/use-agent-chat-stream";
import {
  threadDisplayTitle,
  threadListTitle,
  threadPromptText,
} from "@/lib/managed/agent-chat-thread-title";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
} from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import {
  changeStatusLabel,
  prepareDiffLines,
  type AgentChatDiffLayout,
} from "@/lib/managed/agent-chat-diff-view";
import { defaultSaveMemoryTitle } from "@/lib/managed/agent-chat-sources-view";
import {
  acceptManagedAgentChatGitConfig,
  addManagedAgentChatRepository,
  archiveManagedAgentChatSession,
  createManagedAgentChatGuestLink,
  decideManagedAgentPermission,
  deleteManagedAgentChatSession,
  delegateManagedAgentChatSession,
  fetchManagedAgentChat,
  fetchManagedAgentChatGuestLinks,
  fetchManagedAgentChatDiff,
  fetchManagedAgentChatRepositories,
  forkManagedAgentChatSession,
  renameManagedAgentChatSession,
  revokeManagedAgentChatGuestLink,
  requestManagedAgentChatPullRequest,
  watchManagedAgentChatPullRequest,
  previewRevertManagedAgentChatTurn,
  revertManagedAgentChatTurn,
  saveManagedAgentChatToMemory,
  sendManagedAgentChat,
  setManagedAgentChatMemoryEnabled,
  uploadManagedMemoryFile,
  fetchManagedPairedComputers,
  stopManagedAgentChat,
  type ManagedAgentChatActivity,
  type ManagedAgentChatChange,
  type ManagedAgentChatDiffScope,
  type ManagedAgentChatGuestLink,
  type ManagedAgentChatProvider,
  type ManagedPairedComputer,
  type ManagedAgentChatRepository,
  type ManagedAgentChatSession,
} from "@/lib/managed/client";
import { cn } from "@/lib/utils";

import { sessionLabel, turnCheckpointOptions } from "@/components/managed/agent-chat/widgets";
import { AgentChatComposer } from "@/components/managed/agent-chat/AgentChatComposer";
import { AgentChatDialogs } from "@/components/managed/agent-chat/AgentChatDialogs";
import { AgentChatMessageList } from "@/components/managed/agent-chat/AgentChatMessageList";
import { AgentChatSidePanes } from "@/components/managed/agent-chat/AgentChatSidePanes";
import { AgentChatThreadList } from "@/components/managed/agent-chat/AgentChatThreadList";
import {
  AgentChatPageModelProvider,
  type AgentChatAttachment,
  type AgentChatPageModel,
  type AgentChatPendingConfirm,
  type AgentChatSavedMemoryNotice,
  type AgentChatSaveMemoryDraft,
} from "@/components/managed/agent-chat/model";

function mergeStreamRows<T extends { readonly id: string }>(
  current: readonly T[],
  appended: unknown,
  updated: unknown
): readonly T[] {
  const byId = new Map(current.map((row) => [row.id, row]));
  if (Array.isArray(updated)) {
    for (const row of updated) {
      if (row && typeof row === "object" && "id" in row && typeof row.id === "string") {
        byId.set(row.id, row as T);
      }
    }
  }
  const next = current.map((row) => byId.get(row.id) ?? row);
  if (Array.isArray(appended)) {
    for (const row of appended) {
      if (row && typeof row === "object" && "id" in row && typeof row.id === "string") {
        if (!byId.has(row.id)) next.push(row as T);
      }
    }
  }
  return next;
}

export function AgentChatPage() {
  const managedSession = useManagedSession();
  const canRunShell = /admin|owner/i.test(managedSession.role);
  const [sessions, setSessions] = useState<ManagedAgentChatSession[]>([]);
  const [providers, setProviders] = useState<ManagedAgentChatProvider[]>([]);
  const advertiseProviders = (
    rows: ManagedAgentChatProvider[],
    sessions: readonly { readonly providerId?: string | null }[]
  ) => {
    const usedLocal = sessions.some((session) => session.providerId === "local");
    return rows.filter((provider) => provider.kind !== "local" || provider.available || usedLocal);
  };
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [repoFullName, setRepoFullName] = useState("");
  const [repoRef, setRepoRef] = useState("main");
  const [repoId, setRepoId] = useState<string | null>(null);
  const [repoChoices, setRepoChoices] = useState<readonly ManagedAgentChatRepository[]>([]);
  const [addingRepo, setAddingRepo] = useState(false);
  const [changeAgent, setChangeAgent] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [partialReply, setPartialReply] = useState<string | null>(null);
  const [streamLive, setStreamLive] = useState(false);
  const [newThreadMemoryEnabled, setNewThreadMemoryEnabled] = useState(true);
  const [saveMemoryDraft, setSaveMemoryDraft] = useState<AgentChatSaveMemoryDraft>(null);
  const [savedMemoryNotice, setSavedMemoryNotice] = useState<AgentChatSavedMemoryNotice>(null);
  // Not window.location: after a click on a link it still holds the previous page's address.
  // The screen harness renders this page outside Next, where useSearchParams is null.
  const params = useSearchParams();
  const search =
    params ?? (typeof window === "undefined" ? null : new URLSearchParams(window.location.search));
  const [attachments, setAttachments] = useState<AgentChatAttachment[]>(() => {
    const notePath = search?.get("attachNote")?.trim() ?? "";
    if (!notePath) return [];
    const filename = search?.get("attachName")?.trim() || notePath.split("/").pop() || "Document";
    return [{ id: `doc_${notePath}`, filename, status: "ready", notePath }];
  });
  const [partialSessionId, setPartialSessionId] = useState<string | null>(null);
  if (partialSessionId !== selectedId) {
    setPartialSessionId(selectedId);
    setPartialReply(null);
  }
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hostExecution, setHostExecution] = useState(true);
  const [computers, setComputers] = useState<readonly ManagedPairedComputer[]>([]);
  const [runnerId, setRunnerId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [composingNew, setComposingNew] = useState<boolean>(() =>
    Boolean(search?.get("attachNote")?.trim())
  );
  const [openChange, setOpenChange] = useState<string | null>(null);
  const [checkpointView, setCheckpointView] = useState<string | "latest">("latest");
  const [diffScope, setDiffScope] = useState<ManagedAgentChatDiffScope>("turn");
  const [diffLayout, setDiffLayout] = useState<AgentChatDiffLayout>("unified");
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [personOnly, setPersonOnly] = useState(false);
  const [scopedChanges, setScopedChanges] = useState<readonly ManagedAgentChatChange[] | null>(
    null
  );
  const [changesTruncated, setChangesTruncated] = useState(false);
  const [changesFallbackNote, setChangesFallbackNote] = useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [guestLinks, setGuestLinks] = useState<readonly ManagedAgentChatGuestLink[]>([]);
  const [guestTtlHours, setGuestTtlHours] = useState("24");
  const [guestShareUrl, setGuestShareUrl] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [sessionQuery, setSessionQuery] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<AgentChatPendingConfirm>(null);
  const [diffComments, setDiffComments] = useState<Record<string, string>>({});
  const [rerunPrompt, setRerunPrompt] = useState<string | null>(null);
  const [pane, setPane] = useState<"changes" | "files" | "terminal" | "preview">("changes");
  const [visualReplyPng, setVisualReplyPng] = useState<string | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [phoneThreadOpen, setPhoneThreadOpen] = useState(false);
  const [phoneSurface, setPhoneSurface] = useState<"chat" | "workspace">("chat");
  const localCompleteInFlight = useRef<string | null>(null);
  const selectedStatusRef = useRef<string | null>(null);

  const selected = composingNew
    ? null
    : (sessions.find((session) => session.id === selectedId) ?? null);

  useEffect(() => {
    if (hostExecution) return;
    let cancelled = false;
    const load = () => {
      void fetchManagedPairedComputers()
        .then((listed) => {
          if (!cancelled) setComputers(listed);
        })
        .catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [hostExecution]);

  const reload = useCallback(
    async (sessionId?: string | null) => {
      const res = await fetchManagedAgentChat(sessionId ?? undefined, { includeArchived });
      setProviders(
        advertiseProviders(res.providers ?? [], res.sessions ?? (res.session ? [res.session] : []))
      );
      setHostExecution(res.hostExecution !== false);
      if (res.session) {
        setSessions((prev) => {
          const rest = prev.filter((session) => session.id !== res.session?.id);
          return sortAgentChatSessionsByAttention(res.session ? [res.session, ...rest] : rest);
        });
        // Only fills an empty selection: a poll can finish after the person moved to another thread.
        const loadedId = res.session.id;
        setSelectedId((current) => current ?? loadedId);
        if (res.browserComplete && localCompleteInFlight.current !== res.session.id) {
          localCompleteInFlight.current = res.session.id;
          void completeBrowserLocalHandoff({
            sessionId: res.session.id,
            handoff: res.browserComplete,
          })
            .then((completed) => {
              if (completed.skipped) return;
              setSessions((prev) => [
                completed.session,
                ...prev.filter((row) => row.id !== completed.session.id),
              ]);
            })
            .catch((cause) => {
              const failedSession =
                cause && typeof cause === "object" && "session" in cause
                  ? (cause as { session?: ManagedAgentChatSession }).session
                  : null;
              if (failedSession) {
                setSessions((prev) => [
                  failedSession,
                  ...prev.filter((row) => row.id !== failedSession.id),
                ]);
              }
              setError(
                cause instanceof Error ? cause.message : "Could not complete the local turn"
              );
            })
            .finally(() => {
              if (localCompleteInFlight.current === res.session?.id) {
                localCompleteInFlight.current = null;
              }
            });
        }
        return res.session;
      }
      const next = sortAgentChatSessionsByAttention(res.sessions ?? []);
      setSessions(next);
      setSelectedId((current) => current ?? next[0]?.id ?? null);
      return next[0] ?? null;
    },
    [includeArchived]
  );

  useEffect(() => {
    let cancelled = false;
    void fetchManagedAgentChat(undefined, { includeArchived })
      .then((res) => {
        if (cancelled) return;
        const listed = sortAgentChatSessionsByAttention(res.sessions ?? []);
        setSessions(listed);
        const advertised = advertiseProviders(res.providers ?? [], listed);
        setProviders(advertised);
        setHostExecution(res.hostExecution !== false);
        const ready = advertised.find((provider) => provider.available && provider.models[0]);
        const fallback = advertised.find(
          (provider) =>
            Boolean(provider.models[0]) || (provider.kind === "cloud-model" && provider.available)
        );
        const initial = ready ?? fallback;
        setProviderId(initial?.id ?? "");
        setModelId(initial?.models[0] ?? "");
        setSelectedId((current) => {
          if (current && listed.some((session) => session.id === current)) return current;
          return listed[0]?.id ?? null;
        });
        // Keep a new thread that "Ask about this" already opened.
        setComposingNew((composing) => composing || listed.length === 0);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setSessions([]);
        setLoading(false);
        setError("Could not load Agent Chat.");
      });
    void fetchManagedAgentChatRepositories()
      .then((res) => {
        if (cancelled) return;
        setRepoChoices(res.repositories ?? []);
        const firstRegistered =
          (res.repositories ?? []).find((row) => row.source === "registry") ??
          (res.repositories ?? [])[0];
        if (firstRegistered) {
          setRepoFullName((current) => current || firstRegistered.fullName);
          setRepoRef((current) =>
            current && current !== "main" ? current : firstRegistered.defaultBranch || "main"
          );
          if (firstRegistered.id) {
            setRepoId((current) => current || firstRegistered.id || null);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [includeArchived]);

  useEffect(() => {
    if (!selectedId || composingNew) return;
    let cancelled = false;
    void fetchManagedAgentChat(selectedId)
      .then(async (res) => {
        if (cancelled) return;
        if (res.session) {
          setSessions((prev) => {
            const rest = prev.filter((session) => session.id !== res.session?.id);
            return sortAgentChatSessionsByAttention(res.session ? [res.session, ...rest] : rest);
          });
        }
        if (!res.session || !res.browserComplete) return;
        if (localCompleteInFlight.current === res.session.id) return;
        localCompleteInFlight.current = res.session.id;
        setBusy(true);
        try {
          const completed = await completeBrowserLocalHandoff({
            sessionId: res.session.id,
            handoff: res.browserComplete,
          });
          if (cancelled || completed.skipped) return;
          setSessions((prev) => [
            completed.session,
            ...prev.filter((row) => row.id !== completed.session.id),
          ]);
        } catch (cause) {
          if (cancelled) return;
          const failedSession =
            cause && typeof cause === "object" && "session" in cause
              ? (cause as { session?: ManagedAgentChatSession }).session
              : null;
          if (failedSession) {
            setSessions((prev) => [
              failedSession,
              ...prev.filter((row) => row.id !== failedSession.id),
            ]);
          }
          setError(cause instanceof Error ? cause.message : "Could not complete the local turn");
        } finally {
          if (localCompleteInFlight.current === res.session.id) {
            localCompleteInFlight.current = null;
          }
          if (!cancelled) setBusy(false);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [composingNew, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void fetchManagedAgentChatGuestLinks(selectedId)
      .then((res) => {
        if (!cancelled) setGuestLinks(res.links ?? []);
      })
      .catch(() => {
        if (!cancelled) setGuestLinks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  useEffect(() => {
    selectedStatusRef.current = selected?.status ?? null;
  }, [selected?.status]);

  const selectedRunning = selected?.status === "working" || selected?.status === "waiting_approval";
  const selectedHostBadge = selected ? formatAgentChatHostBadge(selected) : null;
  const anyRunning = sessions.some(
    (session) => session.status === "working" || session.status === "waiting_approval"
  );

  useAgentChatStream({
    sessionId: selectedId,
    onLiveChange: setStreamLive,
    onUpdate: (update) => {
      if (!selectedId) return;
      setSessions((prev) =>
        prev.map((session) => {
          if (session.id !== selectedId) return session;
          const messages = Array.isArray(update.messages)
            ? (update.messages as typeof session.messages)
            : mergeStreamRows(session.messages, update.messagesAppended, update.messagesUpdated);
          const activity = Array.isArray(update.activity)
            ? (update.activity as typeof session.activity)
            : mergeStreamRows(
                session.activity ?? [],
                update.activityAppended,
                update.activityUpdated
              );
          return {
            ...session,
            status: (update.status as typeof session.status) ?? session.status,
            reason: update.reason === undefined ? session.reason : update.reason,
            pendingPermission:
              update.pendingPermission === undefined
                ? session.pendingPermission
                : ((update.pendingPermission as typeof session.pendingPermission) ?? null),
            pendingGitConfigChange:
              update.pendingGitConfigChange === undefined
                ? session.pendingGitConfigChange
                : ((update.pendingGitConfigChange as typeof session.pendingGitConfigChange) ??
                  null),
            activity,
            messages,
          };
        })
      );
      if (update.partial !== undefined) setPartialReply(update.partial);
      if (
        shouldReloadSelectedAgentChatThread({
          previousStatus: selectedStatusRef.current,
          nextStatus: update.status,
        })
      ) {
        selectedStatusRef.current = update.status ?? selectedStatusRef.current;
        void reload(selectedId).catch(() => undefined);
      }
    },
  });

  useEffect(() => {
    return startAgentChatThreadListRefresh({
      streamLive,
      refresh: () => {
        void fetchManagedAgentChat(undefined, { includeArchived })
          .then((res) => {
            const listed = sortAgentChatSessionsByAttention(res.sessions ?? []);
            setSessions((prev) =>
              mergeAgentChatSessionsAfterListRefresh({
                previous: prev,
                listed,
                selectedId,
                streamLive,
              })
            );
          })
          .catch(() => undefined);
      },
    });
  }, [includeArchived, selectedId, streamLive]);

  useEffect(() => {
    if (!selectedId || streamLive || (!selectedRunning && !anyRunning && !busy)) return;
    const timer = window.setInterval(() => {
      void reload(selectedId).catch(() => undefined);
      void fetchManagedAgentChat(undefined, { includeArchived })
        .then((res) => setSessions(sortAgentChatSessionsByAttention(res.sessions ?? [])))
        .catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [anyRunning, busy, includeArchived, reload, selectedId, selectedRunning, streamLive]);

  const selectedPullRequestUrl = selected?.pullRequest?.url ?? null;
  const selectedCheckConclusion = selected?.pullRequest?.checks?.conclusion ?? null;
  useEffect(() => {
    if (!selectedId || !selectedPullRequestUrl) return;
    if (selectedCheckConclusion === "success") return;
    let cancelled = false;
    const poll = () => {
      void watchManagedAgentChatPullRequest({ sessionId: selectedId })
        .then((res) => {
          if (cancelled) return;
          setSessions((prev) =>
            sortAgentChatSessionsByAttention([
              res.session,
              ...prev.filter((session) => session.id !== res.session.id),
            ])
          );
        })
        .catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selectedCheckConclusion, selectedId, selectedPullRequestUrl]);

  async function onRenameSession(session: ManagedAgentChatSession, title: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await renameManagedAgentChatSession({ sessionId: session.id, title });
      setSessions((prev) =>
        sortAgentChatSessionsByAttention([
          res.session,
          ...prev.filter((row) => row.id !== res.session.id),
        ])
      );
      setRenamingId(null);
      setRenameDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename the thread");
    } finally {
      setBusy(false);
    }
  }

  async function onArchiveSession(session: ManagedAgentChatSession) {
    if (busy) return;
    if (pendingConfirm?.kind !== "archive" || pendingConfirm.sessionId !== session.id) {
      setPendingConfirm({
        kind: "archive",
        sessionId: session.id,
        message: `Archive "${session.title}"? It will leave the default thread list.`,
      });
      return;
    }
    setPendingConfirm(null);
    setBusy(true);
    setError(null);
    try {
      const res = await archiveManagedAgentChatSession({ sessionId: session.id });
      if (includeArchived) {
        setSessions((prev) =>
          sortAgentChatSessionsByAttention([
            res.session,
            ...prev.filter((row) => row.id !== res.session.id),
          ])
        );
      } else {
        setSessions((prev) => prev.filter((row) => row.id !== session.id));
        if (selectedId === session.id) {
          setSelectedId(null);
          setComposingNew(true);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not archive the thread");
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteSession(session: ManagedAgentChatSession) {
    if (busy) return;
    if (pendingConfirm?.kind !== "delete" || pendingConfirm.sessionId !== session.id) {
      setPendingConfirm({
        kind: "delete",
        sessionId: session.id,
        message: `Delete "${session.title}"? The thread is hidden from lists; journal and audit rows stay on disk.`,
      });
      return;
    }
    setPendingConfirm(null);
    setBusy(true);
    setError(null);
    try {
      await deleteManagedAgentChatSession({ sessionId: session.id });
      setSessions((prev) => prev.filter((row) => row.id !== session.id));
      if (selectedId === session.id) {
        setSelectedId(null);
        setComposingNew(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete the thread");
    } finally {
      setBusy(false);
    }
  }

  async function onDelegateSession(session: ManagedAgentChatSession) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await delegateManagedAgentChatSession({ sessionId: session.id });
      const listed = await fetchManagedAgentChat(undefined, { includeArchived });
      setSessions(sortAgentChatSessionsByAttention(listed.sessions ?? [res.session]));
      setSelectedId(res.session.id);
      setComposingNew(false);
      setChangeAgent(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start a child thread");
    } finally {
      setBusy(false);
    }
  }

  async function onForkSession(session: ManagedAgentChatSession, handoff = false) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await forkManagedAgentChatSession({ sessionId: session.id, handoff });
      if (handoff) setChangeAgent(true);
      setSessions((prev) =>
        sortAgentChatSessionsByAttention([
          res.session,
          ...prev.filter((row) => row.id !== res.session.id),
        ])
      );
      setSelectedId(res.session.id);
      setComposingNew(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not fork the thread");
    } finally {
      setBusy(false);
    }
  }

  async function onToggleMemory(enabled: boolean) {
    if (!selected) {
      setNewThreadMemoryEnabled(enabled);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await setManagedAgentChatMemoryEnabled({
        sessionId: selected.id,
        memoryEnabled: enabled,
      });
      setSessions((prev) => [res.session, ...prev.filter((row) => row.id !== res.session.id)]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update memory setting");
    } finally {
      setBusy(false);
    }
  }

  function onOpenSaveToMemory(message: ManagedAgentChatSession["messages"][number]) {
    if (!selected) return;
    setSavedMemoryNotice(null);
    setSaveMemoryDraft({
      sessionId: selected.id,
      title: defaultSaveMemoryTitle(message.text, selected.title),
      content: message.text,
      visibility: "private",
      localOnly: selected.localOnly === true,
    });
  }

  async function onConfirmSaveToMemory() {
    if (!saveMemoryDraft) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveManagedAgentChatToMemory({
        sessionId: saveMemoryDraft.sessionId,
        title: saveMemoryDraft.title,
        content: saveMemoryDraft.content,
        visibility: saveMemoryDraft.visibility,
      });
      setSaveMemoryDraft(null);
      setSavedMemoryNotice({
        path: saved.path,
        title: saved.title,
        localOnly: saved.localOnly,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save note to memory");
    } finally {
      setBusy(false);
    }
  }

  async function onAttachFiles(files: readonly File[]) {
    if (files.length === 0) return;
    setError(null);
    for (const file of files) {
      const id = `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      setAttachments((prev) => [
        ...prev,
        { id, filename: file.name || "document", status: "uploading" },
      ]);
      try {
        setAttachments((prev) =>
          prev.map((row) => (row.id === id ? { ...row, status: "reading" } : row))
        );
        const uploaded = await uploadManagedMemoryFile(file, "private");
        setAttachments((prev) =>
          prev.map((row) =>
            row.id === id
              ? {
                  ...row,
                  status: "ready",
                  notePath: uploaded.notePath,
                  notice: uploaded.notice,
                  needsTextRecognition: uploaded.needsTextRecognition,
                }
              : row
          )
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not attach this file.";
        setAttachments((prev) =>
          prev.map((row) => (row.id === id ? { ...row, status: "failed", error: message } : row))
        );
      }
    }
  }

  function onRemoveAttachment(id: string) {
    setAttachments((prev) => prev.filter((row) => row.id !== id));
  }

  const attachmentsReady = attachments.every((row) => row.status === "ready");

  const boundProviderId =
    selected?.providerId && !composingNew && !changeAgent ? selected.providerId : providerId;
  const selectedProvider = providers.find((provider) => provider.id === boundProviderId) ?? null;
  const threadModelId =
    selected?.providerId === boundProviderId && !composingNew && !changeAgent
      ? (selected.modelId ?? "")
      : "";
  const cloudTyped =
    selectedProvider?.kind === "cloud-model" &&
    selectedProvider.available &&
    Boolean(modelId.trim());
  const boundModelId =
    threadModelId &&
    (selectedProvider?.models.includes(threadModelId) || selectedProvider?.kind === "cloud-model")
      ? threadModelId
      : modelId && (selectedProvider?.models.includes(modelId) || cloudTyped)
        ? modelId
        : (selectedProvider?.models[0] ?? "");
  const modelChoices = selectedProvider?.models ?? [];
  const codingAgentSelected = selectedProvider?.kind === "coding-agent";
  const needsRepository = composingNew && codingAgentSelected && hostExecution;
  const repositoryReady = Boolean(repoFullName.trim().includes("/"));
  const chosenComputer = computers.find((row) => row.id === runnerId && row.mine) ?? null;
  const computerStatus = (() => {
    if (hostExecution || !codingAgentSelected) return null;
    if (computers.filter((row) => row.mine).length === 0)
      return "Connect your computer to use coding agents.";
    if (!chosenComputer && composingNew) return "Choose a computer and project for this thread.";
    const computer =
      chosenComputer ?? computers.find((row) => row.id === selected?.runnerId) ?? null;
    if (!computer) return null;
    if (computer.revokedAt) return "This computer was disconnected.";
    if (!computer.online) return "Your computer is offline. This will not run until it is back.";
    const agent = computer.capabilities?.agents.find((row) => row.id === boundProviderId);
    if (agent && !agent.available) {
      return agent.reason?.trim() || "That agent is not installed on your computer.";
    }
    if (computer.online) return "online";
    return null;
  })();
  // Unavailable agents stay sendable so ADR 0020 can journal a blocked thread
  // with the install reason instead of a silent disabled composer.
  const canSend = Boolean(
    boundProviderId &&
    boundModelId &&
    selectedProvider &&
    attachmentsReady &&
    (!needsRepository || repositoryReady) &&
    (hostExecution || !codingAgentSelected || !composingNew || Boolean(runnerId))
  );
  const anyProviderAvailable = providers.some((provider) => provider.available);
  const threadLocked = Boolean(selected?.providerId) && !composingNew && !changeAgent;

  async function onSend() {
    const prompt = draft.trim();
    if (!prompt || !canSend) return;
    setBusy(true);
    setError(null);
    try {
      const attachedNotePaths = attachments
        .filter((row) => row.status === "ready" && row.notePath)
        .map((row) => row.notePath!);
      const res = await sendManagedAgentChat({
        prompt,
        sessionId: composingNew ? undefined : selected?.id,
        providerId: boundProviderId,
        modelId: boundModelId,
        changeAgent,
        repository:
          composingNew && repositoryReady
            ? {
                fullName: repoFullName.trim(),
                ref: repoRef.trim() || "main",
              }
            : null,
        repositoryId: composingNew && repositoryReady ? repoId : null,
        runnerId: hostExecution ? null : runnerId || selected?.runnerId || null,
        projectId: hostExecution ? null : projectId || selected?.projectId || null,
        ...(attachedNotePaths.length > 0 ? { attachedNotePaths } : {}),
        ...(composingNew || !selected ? { memoryEnabled: newThreadMemoryEnabled } : {}),
      });
      setAttachments([]);
      let session = res.session;
      if (res.browserComplete) {
        localCompleteInFlight.current = session.id;
        try {
          const completed = await completeBrowserLocalHandoff({
            sessionId: session.id,
            handoff: res.browserComplete,
          });
          if (!completed.skipped) session = completed.session;
        } catch (cause) {
          const failedSession =
            cause && typeof cause === "object" && "session" in cause
              ? (cause as { session?: ManagedAgentChatSession }).session
              : null;
          if (failedSession) {
            setSessions((prev) => [
              failedSession,
              ...prev.filter((row) => row.id !== failedSession.id),
            ]);
            setSelectedId(failedSession.id);
            setComposingNew(false);
          }
          throw cause instanceof Error ? cause : new Error(String(cause));
        } finally {
          localCompleteInFlight.current = null;
        }
      }
      setDraft("");
      setVisualReplyPng(null);
      setComposingNew(false);
      setChangeAgent(false);
      setSessions((prev) => [session, ...prev.filter((row) => row.id !== session.id)]);
      setSelectedId(session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send message");
    } finally {
      setBusy(false);
    }
  }

  async function onStop() {
    if (!selected?.id || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await stopManagedAgentChat(selected.id);
      setSessions((prev) => [
        res.session,
        ...prev.filter((session) => session.id !== res.session.id),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not stop the turn");
    } finally {
      setBusy(false);
    }
  }

  async function onRevertTurn() {
    if (!selected?.id || busy) return;
    const checkpointRef =
      checkpointView !== "latest" ? checkpointView : selected.checkpointRef?.trim() || null;
    if (!checkpointRef) {
      setError("Select a turn checkpoint to rewind.");
      return;
    }
    if (
      pendingConfirm?.kind !== "revert" ||
      pendingConfirm.sessionId !== selected.id ||
      pendingConfirm.checkpointRef !== checkpointRef
    ) {
      setBusy(true);
      setError(null);
      try {
        const { preview } = await previewRevertManagedAgentChatTurn({
          sessionId: selected.id,
          checkpointRef,
        });
        const fileSummary =
          preview.files.length > 0
            ? `Rewind to checkpoint ${checkpointRef}? This will update ${preview.files.length} file${preview.files.length === 1 ? "" : "s"}:`
            : `Rewind to checkpoint ${checkpointRef}? No worktree files will change; earlier messages after this point will be removed.`;
        setPendingConfirm({
          kind: "revert",
          sessionId: selected.id,
          checkpointRef,
          message: fileSummary,
          files: preview.files,
          warning: preview.warning,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not preview rewind");
      } finally {
        setBusy(false);
      }
      return;
    }
    setPendingConfirm(null);
    setBusy(true);
    setError(null);
    try {
      const res = await revertManagedAgentChatTurn({
        sessionId: selected.id,
        checkpointRef,
      });
      setSessions((prev) => [
        res.session,
        ...prev.filter((session) => session.id !== res.session.id),
      ]);
      setCheckpointView("latest");
      setScopedChanges(null);
      setChangesTruncated(false);
      const lastUser = [...(selected.messages ?? [])]
        .reverse()
        .find((message) => message.role === "operator");
      setRerunPrompt(lastUser?.text ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rewind the turn");
    } finally {
      setBusy(false);
    }
  }

  async function onDecide(
    decision: "allow-once" | "reject-once",
    session: ManagedAgentChatSession | null = selected
  ) {
    const pending = session?.pendingPermission;
    const permissionId = pending?.id;
    if (!permissionId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await decideManagedAgentPermission({
        permissionId,
        decision,
        prompt: pending.prompt,
        argumentDigest: pending.argumentDigest,
        argumentsJson: pending.argumentsJson,
      });
      const listed = await fetchManagedAgentChat(undefined, { includeArchived });
      setSessions(sortAgentChatSessionsByAttention(listed.sessions ?? [res.session]));
      if (selected?.id === res.session.id) {
        setSelectedId(res.session.id);
      }
      notifyManagedReviewChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record the decision");
      if (session?.id) void reload(session.id).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onAcceptGitConfig() {
    const pending = selected?.pendingGitConfigChange;
    if (!selected || !pending || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await acceptManagedAgentChatGitConfig({
        sessionId: selected.id,
        expectedConfigHash: pending.pendingConfigHash,
      });
      setSessions((prev) =>
        sortAgentChatSessionsByAttention([
          res.session,
          ...prev.filter((session) => session.id !== res.session.id),
        ])
      );
      setSelectedId(res.session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not accept git config change");
      void reload(selected.id).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onRequestPullRequest() {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await requestManagedAgentChatPullRequest({ sessionId: selected.id });
      setSessions((prev) => [
        res.session,
        ...prev.filter((session) => session.id !== res.session.id),
      ]);
      setSelectedId(res.session.id);
      notifyManagedReviewChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not park pull request approval");
      void reload(selected.id).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const activity = selected?.activity ?? [];
  const queued = selected?.queued ?? [];
  const turnCheckpoints = turnCheckpointOptions(selected);
  const changes = scopedChanges ?? selected?.changes ?? [];
  const openDiff = changes.find((change) => change.path === openChange) ?? changes[0] ?? null;
  const providerName = selectedProvider?.label ?? "Choose a provider";
  const modelName = boundModelId || "Choose a model";

  useEffect(() => {
    setCheckpointView("latest");
    setDiffScope("turn");
    setScopedChanges(null);
    setChangesTruncated(false);
    setOpenChange(null);
    setPersonOnly(false);
  }, [selectedId]);

  useEffect(() => {
    if (!selected) {
      setScopedChanges(null);
      setChangesTruncated(false);
      setChangesFallbackNote(null);
      return;
    }
    let cancelled = false;
    void fetchManagedAgentChatDiff({
      sessionId: selected.id,
      scope: diffScope,
      checkpointRef:
        diffScope === "turn" && checkpointView !== "latest" ? checkpointView : undefined,
      hideWhitespace,
      personOnly,
    })
      .then((res) => {
        if (cancelled) return;
        setScopedChanges(res.changes);
        setChangesTruncated(res.truncated === true);
        setChangesFallbackNote(res.fallbackNote?.trim() ? res.fallbackNote : null);
        setOpenChange(null);
      })
      .catch(() => {
        if (cancelled) return;
        setScopedChanges([]);
        setChangesTruncated(false);
        setChangesFallbackNote(null);
        setError("Could not load that diff view.");
      });
    return () => {
      cancelled = true;
    };
  }, [checkpointView, diffScope, hideWhitespace, personOnly, selected]);

  const model: AgentChatPageModel = {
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
    modelChoices,
    codingAgentSelected,
    needsRepository,
    repositoryReady,
    computers,
    runnerId,
    setRunnerId,
    projectId,
    setProjectId,
    computerStatus,
    threadLocked,
    onRequestPullRequest,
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
    newThreadMemoryEnabled,
    setNewThreadMemoryEnabled,
    onToggleMemory,
    saveMemoryDraft,
    setSaveMemoryDraft,
    savedMemoryNotice,
    setSavedMemoryNotice,
    onOpenSaveToMemory,
    onConfirmSaveToMemory,
    attachments,
    attachmentsReady,
    onAttachFiles,
    onRemoveAttachment,
  };

  return (
    <AgentChatPageModelProvider value={model}>
      <PageChrome
        fill
        headerClassName={phoneThreadOpen ? "max-md:hidden" : undefined}
        crumbs={["Agent Chat"]}
        title="Agent Chat"
        description="Each thread keeps its provider and model. Coding-agent turns ask before a tool runs."
        actions={
          <Link
            href="/agent-chat/setup"
            className="text-sm text-sky-700 hover:underline"
            data-testid="agent-chat-setup-link"
          >
            Setup
          </Link>
        }
      >
        <p
          className={cn(
            "mb-2 shrink-0 text-xs text-muted-foreground",
            phoneThreadOpen ? "max-md:hidden" : null
          )}
          data-testid="agent-chat-source"
        >
          Agent Chat source: Org session journal
        </p>
        <AgentChatDialogs />

        <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto max-md:flex max-md:flex-col max-md:overflow-hidden min-[1440px]:grid-cols-[minmax(15rem,18rem)_minmax(0,1fr)_minmax(16rem,22rem)] min-[1440px]:overflow-hidden">
          {phoneThreadOpen ? (
            <div
              className="hidden shrink-0 flex-wrap items-center gap-1 max-md:flex"
              data-testid="agent-chat-phone-bar"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="agent-chat-phone-back"
                onClick={() => setPhoneThreadOpen(false)}
              >
                Threads
              </Button>
              <Button
                type="button"
                size="sm"
                variant={phoneSurface === "chat" ? "default" : "ghost"}
                data-testid="agent-chat-phone-chat"
                onClick={() => setPhoneSurface("chat")}
              >
                Chat
              </Button>
              {(
                [
                  ["changes", "Changes"],
                  ["files", "Files"],
                  ["terminal", "Terminal"],
                  ["preview", "Browser"],
                ] as const
              )
                .filter(([id]) => {
                  if (hostExecution || id === "changes") return true;
                  const threadRunner = selected?.runnerId
                    ? (computers.find((row) => row.id === selected.runnerId) ?? null)
                    : null;
                  if (!threadRunner?.mine) return false;
                  if (id === "files") return threadRunner.capabilities?.files === true;
                  if (id === "terminal") return threadRunner.capabilities?.terminal === true;
                  if (id === "preview") return threadRunner.capabilities?.preview === true;
                  return false;
                })
                .map(([id, label]) => (
                  <Button
                    key={id}
                    type="button"
                    size="sm"
                    variant={phoneSurface === "workspace" && pane === id ? "default" : "ghost"}
                    data-testid={`agent-chat-phone-${id}`}
                    onClick={() => {
                      setPane(id);
                      setPhoneSurface("workspace");
                    }}
                  >
                    {label}
                  </Button>
                ))}
            </div>
          ) : null}
          <AgentChatThreadList />
          <section
            className={cn(
              "flex min-h-[max(28rem,calc(100dvh-12rem))] flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10 min-[1440px]:min-h-0 max-md:min-h-0 max-md:flex-1",
              phoneThreadOpen && phoneSurface === "chat" ? null : "max-md:hidden"
            )}
          >
            <AgentChatMessageList />
            <AgentChatComposer />
          </section>
          <AgentChatSidePanes />
        </div>
      </PageChrome>
    </AgentChatPageModelProvider>
  );
}

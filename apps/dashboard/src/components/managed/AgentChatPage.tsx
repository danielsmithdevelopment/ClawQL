"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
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
import { AgentChatAutomationsPanel } from "@/components/managed/AgentChatAutomationsPanel";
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
import { sortAgentChatSessionsByAttention } from "@/lib/managed/live/agent-chat-attention";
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
import {
  addManagedAgentChatRepository,
  addManagedAgentChatRunner,
  registerManagedAgentChatAcpAgent,
  archiveManagedAgentChatSession,
  createManagedAgentChatGuestLink,
  decideManagedAgentPermission,
  deleteManagedAgentChatSession,
  delegateManagedAgentChatSession,
  fetchManagedAgentChat,
  fetchManagedAgentChatGuestLinks,
  fetchManagedAgentChatDiff,
  fetchManagedAgentChatRepositories,
  fetchManagedAgentChatRunners,
  forkManagedAgentChatSession,
  setManagedAgentChatRepositoryCommands,
  setManagedAgentChatRepositoryIncludePaths,
  setManagedAgentChatRepositoryMcp,
  renameManagedAgentChatSession,
  revokeManagedAgentChatGuestLink,
  requestManagedAgentChatPullRequest,
  watchManagedAgentChatPullRequest,
  revertManagedAgentChatTurn,
  sendManagedAgentChat,
  stopManagedAgentChat,
  type ManagedAgentChatActivity,
  type ManagedAgentChatChange,
  type ManagedAgentChatDiffScope,
  type ManagedAgentChatGuestLink,
  type ManagedAgentChatProvider,
  type ManagedAgentChatRepository,
  type ManagedAgentChatSession,
} from "@/lib/managed/client";
import { cn } from "@/lib/utils";

export function AgentChatPage() {
  const managedSession = useManagedSession();
  const canRunShell = /admin|owner/i.test(managedSession.role);
  const [sessions, setSessions] = useState<ManagedAgentChatSession[]>([]);
  const [providers, setProviders] = useState<ManagedAgentChatProvider[]>([]);
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [repoFullName, setRepoFullName] = useState("");
  const [repoRef, setRepoRef] = useState("main");
  const [repoId, setRepoId] = useState<string | null>(null);
  const [repoChoices, setRepoChoices] = useState<readonly ManagedAgentChatRepository[]>([]);
  const [addingRepo, setAddingRepo] = useState(false);
  const [changeAgent, setChangeAgent] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [composingNew, setComposingNew] = useState(false);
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
  const [pendingConfirm, setPendingConfirm] = useState<null | {
    readonly kind: "archive" | "delete" | "revert";
    readonly sessionId: string;
    readonly message: string;
  }>(null);
  const [diffComments, setDiffComments] = useState<Record<string, string>>({});
  const [rerunPrompt, setRerunPrompt] = useState<string | null>(null);
  const [pane, setPane] = useState<"changes" | "files" | "terminal" | "preview">("changes");
  const [visualReplyPng, setVisualReplyPng] = useState<string | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [runners, setRunners] = useState<
    readonly { id: string; label: string; url: string; reachable: boolean }[]
  >([]);
  const [setupCommand, setSetupCommand] = useState("");
  const [checkCommand, setCheckCommand] = useState("");
  const [includePathsText, setIncludePathsText] = useState("");
  const [startCommand, setStartCommand] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrlOrCommand, setMcpUrlOrCommand] = useState("");
  const [skillPathsText, setSkillPathsText] = useState("");
  const [skillAllowlistText, setSkillAllowlistText] = useState("");
  const [runnerLabel, setRunnerLabel] = useState("");
  const [runnerUrl, setRunnerUrl] = useState("");
  const [acpAgentName, setAcpAgentName] = useState("");
  const [acpLaunchCommand, setAcpLaunchCommand] = useState("");
  const [registeringAcp, setRegisteringAcp] = useState(false);

  const selected = composingNew
    ? null
    : (sessions.find((session) => session.id === selectedId) ?? null);

  const reload = useCallback(
    async (sessionId?: string | null) => {
      const res = await fetchManagedAgentChat(sessionId ?? undefined, { includeArchived });
      setProviders(res.providers ?? []);
      if (res.session) {
        setSessions((prev) => {
          const rest = prev.filter((session) => session.id !== res.session?.id);
          return sortAgentChatSessionsByAttention(res.session ? [res.session, ...rest] : rest);
        });
        setSelectedId(res.session.id);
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
        setProviders(res.providers ?? []);
        const ready = (res.providers ?? []).find(
          (provider) => provider.available && provider.models[0]
        );
        const fallback = (res.providers ?? []).find((provider) => provider.models[0]);
        const initial = ready ?? fallback;
        setProviderId(initial?.id ?? "");
        setModelId(initial?.models[0] ?? "");
        setSelectedId((current) => {
          if (current && listed.some((session) => session.id === current)) return current;
          return listed[0]?.id ?? null;
        });
        setComposingNew(listed.length === 0);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setSessions([]);
        setLoading(false);
        setError("Could not load Agent Chat.");
      });
    void fetchManagedAgentChatRunners()
      .then((hosts) => {
        if (!cancelled) setRunners(hosts);
      })
      .catch(() => undefined);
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

  const selectedRunning = selected?.status === "working" || selected?.status === "waiting_approval";
  const selectedHostBadge = selected ? formatAgentChatHostBadge(selected) : null;
  const anyRunning = sessions.some(
    (session) => session.status === "working" || session.status === "waiting_approval"
  );

  useEffect(() => {
    if (!selectedId || (!selectedRunning && !anyRunning && !busy)) return;
    const timer = window.setInterval(() => {
      void reload(selectedId).catch(() => undefined);
      void fetchManagedAgentChat(undefined, { includeArchived })
        .then((res) => setSessions(sortAgentChatSessionsByAttention(res.sessions ?? [])))
        .catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [anyRunning, busy, includeArchived, reload, selectedId, selectedRunning]);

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

  const boundProviderId =
    selected?.providerId && !composingNew && !changeAgent ? selected.providerId : providerId;
  const boundModelId = modelId || selected?.modelId || "";
  const selectedProvider = providers.find((provider) => provider.id === boundProviderId) ?? null;
  const modelChoices = selectedProvider?.models.includes(boundModelId)
    ? selectedProvider.models
    : boundModelId
      ? [...(selectedProvider?.models ?? []), boundModelId]
      : (selectedProvider?.models ?? []);
  const codingAgentSelected = selectedProvider?.kind === "coding-agent";
  const needsRepository = composingNew && codingAgentSelected;
  const repositoryReady = Boolean(repoFullName.trim().includes("/"));
  // Unavailable agents stay sendable so ADR 0020 can journal a blocked thread
  // with the install reason instead of a silent disabled composer.
  const canSend = Boolean(
    boundProviderId && boundModelId && selectedProvider && (!needsRepository || repositoryReady)
  );
  const anyProviderAvailable = providers.some((provider) => provider.available);
  const threadLocked = Boolean(selected?.providerId) && !composingNew && !changeAgent;

  async function onSend() {
    const prompt = draft.trim();
    if (!prompt || !canSend) return;
    setBusy(true);
    setError(null);
    try {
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
      });
      setDraft("");
      setVisualReplyPng(null);
      setComposingNew(false);
      setChangeAgent(false);
      setSessions((prev) => [
        res.session,
        ...prev.filter((session) => session.id !== res.session.id),
      ]);
      setSelectedId(res.session.id);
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
      setError("Select a turn checkpoint to revert.");
      return;
    }
    const notRestorable = changes.filter(
      (change) => change.kind === "binary" || change.kind === "too_large"
    );
    const preview = notRestorable
      .slice(0, 5)
      .map((change) => `• ${change.path} (${change.kind})`)
      .join("\n");
    const confirmLines = [
      "Revert text changes for this turn?",
      "Only text files at or under 64 KB are restored. Binary and oversized files keep their post-turn contents.",
    ];
    if (notRestorable.length > 0) {
      confirmLines.push(
        "",
        `${notRestorable.length} path${notRestorable.length === 1 ? "" : "s"} not restorable:`,
        preview,
        notRestorable.length > 5 ? `…and ${notRestorable.length - 5} more` : ""
      );
    }
    if (pendingConfirm?.kind !== "revert" || pendingConfirm.sessionId !== selected.id) {
      setPendingConfirm({
        kind: "revert",
        sessionId: selected.id,
        message: confirmLines.filter(Boolean).join(" "),
      });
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
      setError(err instanceof Error ? err.message : "Could not revert the turn");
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

  return (
    <PageChrome
      crumbs={["Agent Chat"]}
      title="Agent Chat"
      description="Each thread keeps its provider and model. Coding-agent turns ask before a tool runs. The work log and file changes stay with the thread."
    >
      <p className="mb-3 text-xs text-muted-foreground" data-testid="agent-chat-source">
        Agent Chat source: Org session journal
      </p>
      {pendingConfirm ? (
        <div
          className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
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
          className="mb-3 flex flex-wrap items-center gap-2 text-sm"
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

      <div className="grid h-[min(74vh,52rem)] min-h-[36rem] gap-3 xl:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)_minmax(16rem,24rem)]">
        <aside className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
          <div className="flex items-center justify-between gap-2 px-3 py-2.5">
            <h2 className="text-sm font-medium">{boardOpen ? "Board" : "Threads"}</h2>
            <Button
              type="button"
              variant="ghost"
              size="sm"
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
              }}
            >
              New
            </Button>
          </div>
          <label className="block px-3 pb-2">
            <span className="sr-only">Search threads</span>
            <input
              data-testid="agent-chat-session-search"
              className="w-full rounded-md border bg-background px-2 py-1 text-sm"
              placeholder="Search threads"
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
              <div className="flex flex-col gap-2" data-testid="agent-chat-board">
                {Object.entries(
                  sessions.reduce<Record<string, ManagedAgentChatSession[]>>((groups, session) => {
                    const key = session.repository?.fullName ?? "No repository";
                    groups[key] = [...(groups[key] ?? []), session];
                    return groups;
                  }, {})
                ).map(([repo, rows]) => (
                  <section key={repo}>
                    <h3 className="px-1 text-xs font-medium text-muted-foreground">{repo}</h3>
                    <ul>
                      {rows.map((session) => (
                        <li key={session.id}>
                          <button
                            type="button"
                            className="w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                            onClick={() => {
                              setSelectedId(session.id);
                              setComposingNew(false);
                              setBoardOpen(false);
                            }}
                          >
                            <span className="block truncate">{session.title}</span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {session.status}
                              {session.hostLabel ? ` · ${session.hostLabel}` : ""}
                              {session.lastCommandResult
                                ? ` · ${session.lastCommandResult.kind} ${
                                    session.lastCommandResult.passed ? "passed" : "failed"
                                  }`
                                : ""}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            ) : loading ? (
              <p className="px-2 py-6 text-sm text-muted-foreground">Loading threads</p>
            ) : sessions.length === 0 ? (
              <Empty className="border-0 p-4" data-testid="agent-chat-empty">
                <EmptyHeader>
                  <EmptyTitle>No threads yet</EmptyTitle>
                  <EmptyDescription>
                    {anyProviderAvailable
                      ? "Send a message to start one."
                      : "No coding agent or local model is available on this server yet."}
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
                      session.id.toLowerCase().includes(q) ||
                      (session.messages ?? []).some((message) =>
                        message.text.toLowerCase().includes(q)
                      )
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
                            }}
                            className="min-w-0 flex-1 px-2.5 py-2 text-left"
                          >
                            <p className="truncate text-sm font-medium">
                              {session.title}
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
                            </p>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              {statusLabel(session.status)}
                              {session.parentSessionId ? " · child thread" : ""}
                              {session.repository
                                ? ` · ${session.repository.fullName}`
                                : session.workspaceLabel
                                  ? ` · ${session.workspaceLabel}`
                                  : ""}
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
          <div
            className="max-h-40 min-h-0 overflow-y-auto border-t px-3 py-2"
            data-testid="agent-chat-runners"
          >
            <p className="text-xs font-medium">Runners</p>
            <ul className="mt-1 flex flex-col gap-1">
              {runners.map((runner) => (
                <li key={runner.id} className="truncate text-xs text-muted-foreground">
                  {runner.label} · {runner.reachable ? "reachable" : "unreachable"}
                </li>
              ))}
            </ul>
            <form
              className="mt-2 flex flex-col gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                void addManagedAgentChatRunner({ label: runnerLabel, url: runnerUrl })
                  .then(() => fetchManagedAgentChatRunners())
                  .then(setRunners)
                  .catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : "Could not add runner");
                  });
              }}
            >
              <input
                className="h-7 rounded-md border bg-background px-2 text-xs"
                placeholder="Runner label"
                value={runnerLabel}
                onChange={(event) => setRunnerLabel(event.target.value)}
              />
              <input
                className="h-7 rounded-md border bg-background px-2 text-xs"
                placeholder="https://runner"
                value={runnerUrl}
                onChange={(event) => setRunnerUrl(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline">
                Add runner
              </Button>
            </form>
          </div>
          <AgentChatAutomationsPanel
            canManage={canRunShell}
            repositories={repoChoices}
            providers={providers}
          />
        </aside>

        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
          <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-chat-transcript">
            {!selected ? (
              <Empty className="flex-1 border-0" data-testid="agent-chat-start">
                <EmptyHeader>
                  <EmptyTitle>
                    {anyProviderAvailable ? "Start a thread" : "No agent available"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {anyProviderAvailable
                      ? "Choose a repository, provider, and model, then send. Coding agents clone a real checkout into the session workspace."
                      : "Install an official coding-agent CLI on this server, or run a local model on loopback. Sending with an unavailable agent records a blocked thread with the reason — it does not invent a reply."}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5">
                  <p className="truncate text-sm font-medium" data-testid="agent-chat-thread-label">
                    {sessionLabel(selected)}
                  </p>
                  <Badge variant="outline">{statusLabel(selected.status)}</Badge>
                </div>
                <div
                  className="flex flex-wrap items-center gap-2 border-b px-4 py-2"
                  data-testid="agent-chat-guest-links"
                >
                  <p className="text-xs text-muted-foreground">Guest link</p>
                  <select
                    className="h-7 rounded-md border bg-background px-2 text-xs"
                    value={guestTtlHours}
                    onChange={(event) => setGuestTtlHours(event.target.value)}
                    aria-label="Guest link expiry"
                    data-testid="agent-chat-guest-ttl"
                  >
                    <option value="1">1 hour</option>
                    <option value="24">24 hours</option>
                    <option value="168">7 days</option>
                  </select>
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
                                err instanceof Error
                                  ? err.message
                                  : "Could not revoke the guest link"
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
                {selected.repository ? (
                  <p
                    className="border-b px-4 py-1.5 text-xs text-muted-foreground"
                    data-testid="agent-chat-repository"
                  >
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
                  <p
                    className="border-b px-4 py-1.5 text-xs text-muted-foreground"
                    data-testid="agent-chat-workspace"
                  >
                    Workspace {selected.workspaceLabel}
                  </p>
                ) : null}
                {selectedHostBadge ? (
                  <p
                    className="border-b px-4 py-1.5 text-xs text-muted-foreground"
                    data-testid="agent-chat-host"
                  >
                    {selectedHostBadge}
                  </p>
                ) : null}
                {selected.parentSessionId ? (
                  <p
                    className="border-b px-4 py-1.5 text-xs text-muted-foreground"
                    data-testid="agent-chat-parent-link"
                  >
                    Child of {selected.parentSessionId}. Repository stays{" "}
                    {selected.repository?.fullName ?? "unbound"}. Approval remains required.
                  </p>
                ) : null}
                {sessions.filter((row) => row.parentSessionId === selected.id).length > 0 ? (
                  <div
                    className="border-b px-4 py-1.5 text-xs text-muted-foreground"
                    data-testid="agent-chat-child-list"
                  >
                    Child threads:{" "}
                    {sessions
                      .filter((row) => row.parentSessionId === selected.id)
                      .map((row) => row.id)
                      .join(", ")}
                  </div>
                ) : null}
                <GovernanceSummary session={selected} />
                <MessageScrollerProvider autoScroll defaultScrollPosition="end">
                  <MessageScroller className="h-auto min-h-0 flex-1">
                    <MessageScrollerViewport className="px-4 py-4">
                      <MessageScrollerContent className="gap-5">
                        {selected.messages.map((message) => (
                          <MessageScrollerItem
                            key={message.id}
                            messageId={message.id}
                            scrollAnchor={message.role === "operator"}
                          >
                            <ThreadMessage message={message} agentLabel={sessionLabel(selected)} />
                          </MessageScrollerItem>
                        ))}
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
                    <MessageScrollerButton />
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

          {selected?.pendingPermission ? (
            <Item variant="outline" className="mx-3 mb-2" data-testid="agent-chat-permission">
              <ItemMedia>
                <ShieldIcon />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>Permission requested</ItemTitle>
                <ItemDescription>{selected.pendingPermission.prompt}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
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
                  disabled={busy}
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
            <p className="px-4 pb-2 text-sm text-destructive" data-testid="agent-chat-error">
              {error}
            </p>
          ) : null}

          <form
            className="border-t p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void onSend();
            }}
          >
            <InputGroup className="h-auto" data-testid="agent-chat-target">
              <InputGroupAddon align="block-start" className="justify-between">
                <p
                  className="text-sm font-medium text-foreground"
                  data-testid="agent-chat-talking-to"
                >
                  {canSend
                    ? selectedProvider?.available
                      ? `Talking to ${providerName} · ${modelName}`
                      : `${providerName} is unavailable — send to record why`
                    : "Choose a provider and model before sending."}
                </p>
                {selected?.providerId && !composingNew ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="agent-chat-change-agent"
                    onClick={() => setChangeAgent((value) => !value)}
                  >
                    {changeAgent ? "Keep this agent" : "Change agent"}
                  </Button>
                ) : null}
              </InputGroupAddon>
              {composingNew && codingAgentSelected ? (
                <div
                  className="mb-2 flex flex-wrap items-center gap-2 px-0.5"
                  data-testid="agent-chat-repository-picker"
                >
                  <label className="sr-only" htmlFor="agent-chat-repo">
                    Repository
                  </label>
                  <input
                    id="agent-chat-repo"
                    data-testid="agent-chat-repo"
                    list="agent-chat-repo-choices"
                    className="h-8 min-w-[12rem] flex-1 rounded-md border border-input bg-background px-2 text-sm"
                    placeholder="owner/repo"
                    value={repoFullName}
                    onChange={(event) => {
                      const value = event.target.value;
                      setRepoFullName(value);
                      const match = repoChoices.find((row) => row.fullName === value.trim());
                      if (match?.defaultBranch) setRepoRef(match.defaultBranch);
                      setRepoId(match?.id ?? null);
                    }}
                  />
                  <datalist id="agent-chat-repo-choices">
                    {repoChoices.map((row) => (
                      <option
                        key={row.id ?? `${row.source}-${row.fullName}`}
                        value={row.fullName}
                        label={
                          row.source === "registry"
                            ? `${row.fullName} (org)`
                            : `${row.fullName} (add)`
                        }
                      />
                    ))}
                  </datalist>
                  <label className="sr-only" htmlFor="agent-chat-repo-ref">
                    Branch
                  </label>
                  <input
                    id="agent-chat-repo-ref"
                    data-testid="agent-chat-repo-ref"
                    className="h-8 w-36 rounded-md border border-input bg-background px-2 text-sm"
                    placeholder="branch"
                    value={repoRef}
                    onChange={(event) => setRepoRef(event.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="agent-chat-add-repository"
                    disabled={addingRepo || !repositoryReady}
                    onClick={() => {
                      void (async () => {
                        setAddingRepo(true);
                        setError(null);
                        try {
                          const res = await addManagedAgentChatRepository({
                            fullName: repoFullName.trim(),
                            defaultRef: repoRef.trim() || "main",
                          });
                          setRepoId(res.repository.id);
                          const listed = await fetchManagedAgentChatRepositories();
                          setRepoChoices(listed.repositories ?? []);
                        } catch (err) {
                          setError(err instanceof Error ? err.message : "Could not add repository");
                        } finally {
                          setAddingRepo(false);
                        }
                      })();
                    }}
                  >
                    {addingRepo ? "Adding…" : repoId ? "Registered" : "Add to org"}
                  </Button>
                </div>
              ) : null}
              {visualReplyPng ? (
                <img
                  alt="Captured element"
                  data-testid="agent-chat-visual-reply"
                  className="mb-2 max-h-24 rounded-md border"
                  src={`data:image/png;base64,${visualReplyPng}`}
                />
              ) : null}
              {canRunShell ? (
                <div
                  className="mb-2 flex flex-wrap items-center gap-2 px-0.5"
                  data-testid="agent-chat-acp-hatch"
                >
                  <label className="sr-only" htmlFor="agent-chat-acp-name">
                    ACP agent name
                  </label>
                  <input
                    id="agent-chat-acp-name"
                    data-testid="agent-chat-acp-name"
                    className="h-8 min-w-[8rem] flex-1 rounded-md border border-input bg-background px-2 text-sm"
                    placeholder="ACP agent name"
                    value={acpAgentName}
                    onChange={(event) => setAcpAgentName(event.target.value)}
                  />
                  <label className="sr-only" htmlFor="agent-chat-acp-command">
                    ACP launch command
                  </label>
                  <input
                    id="agent-chat-acp-command"
                    data-testid="agent-chat-acp-command"
                    className="h-8 min-w-[12rem] flex-1 rounded-md border border-input bg-background px-2 text-sm"
                    placeholder="program --acp"
                    value={acpLaunchCommand}
                    onChange={(event) => setAcpLaunchCommand(event.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="agent-chat-register-acp"
                    disabled={registeringAcp || !acpAgentName.trim() || !acpLaunchCommand.trim()}
                    onClick={() => {
                      void (async () => {
                        setRegisteringAcp(true);
                        setError(null);
                        try {
                          await registerManagedAgentChatAcpAgent({
                            name: acpAgentName.trim(),
                            command: acpLaunchCommand.trim(),
                          });
                          setAcpAgentName("");
                          setAcpLaunchCommand("");
                          await reload();
                        } catch (err) {
                          setError(
                            err instanceof Error ? err.message : "Could not register ACP agent"
                          );
                        } finally {
                          setRegisteringAcp(false);
                        }
                      })();
                    }}
                  >
                    {registeringAcp ? "Registering…" : "Register ACP agent"}
                  </Button>
                </div>
              ) : null}
              <label className="sr-only" htmlFor="agent-chat-composer">
                Message
              </label>
              <InputGroupTextarea
                id="agent-chat-composer"
                data-testid="agent-chat-composer"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void onSend();
                  }
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
                    event.preventDefault();
                    document
                      .querySelector<HTMLInputElement>("[data-testid=agent-chat-session-search]")
                      ?.focus();
                  }
                }}
                rows={3}
                placeholder="Describe the change you want"
              />
              <label className="px-3 text-xs text-muted-foreground">
                Attach a text file
                <input
                  data-testid="agent-chat-attach"
                  type="file"
                  accept=".txt,.md,.json,.ts,.tsx,.js,.py"
                  className="ml-2"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    void file.text().then((text) => {
                      setDraft(
                        (prev) => `${prev}${prev ? "\n\n" : ""}[attachment ${file.name}]\n${text}`
                      );
                    });
                    event.target.value = "";
                  }}
                />
              </label>
              <div className="flex items-center gap-2 px-3">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="agent-chat-dictate"
                  onClick={() => {
                    const speechWindow = window as Window & {
                      SpeechRecognition?: new () => {
                        onresult:
                          | ((event: {
                              results: ArrayLike<ArrayLike<{ transcript?: string }>>;
                            }) => void)
                          | null;
                        start: () => void;
                      };
                      webkitSpeechRecognition?: new () => {
                        onresult:
                          | ((event: {
                              results: ArrayLike<ArrayLike<{ transcript?: string }>>;
                            }) => void)
                          | null;
                        start: () => void;
                      };
                    };
                    const Speech =
                      speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
                    if (!Speech) {
                      setError("This browser does not support dictation.");
                      return;
                    }
                    const recognition = new Speech();
                    recognition.onresult = (event) => {
                      const text = Array.from(event.results)
                        .map((result) => result[0]?.transcript ?? "")
                        .join(" ")
                        .trim();
                      if (text) setDraft((prev) => `${prev}${prev ? " " : ""}${text}`);
                    };
                    recognition.start();
                  }}
                >
                  Dictate
                </Button>
              </div>
              <InputGroupAddon align="block-end" className="flex-wrap justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      data-testid="agent-chat-provider"
                      disabled={threadLocked}
                      className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-w-52")}
                    >
                      <span className="truncate">{providerName}</span>
                      <ChevronDownIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="top" className="w-64">
                      {providers
                        .filter((provider) => !provider.id.startsWith("acp_") || provider.available)
                        .map((provider) => (
                          <DropdownMenuItem
                            key={provider.id}
                            disabled={provider.models.length === 0}
                            data-testid={`agent-chat-provider-option-${provider.id}`}
                            onClick={() => {
                              setProviderId(provider.id);
                              setModelId(provider.models[0] ?? "");
                            }}
                          >
                            {provider.available
                              ? provider.label
                              : `${provider.label} — unavailable`}
                          </DropdownMenuItem>
                        ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      data-testid="agent-chat-model"
                      disabled={!selectedProvider || modelChoices.length === 0}
                      className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-w-56")}
                    >
                      <span className="truncate">{modelName}</span>
                      <ChevronDownIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="top" className="w-64">
                      {modelChoices.map((model) => (
                        <DropdownMenuItem
                          key={model}
                          data-testid={`agent-chat-model-option-${model}`}
                          onClick={() => setModelId(model)}
                        >
                          {model}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div className="flex items-center gap-1.5">
                  {selectedRunning ? (
                    <InputGroupButton
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="agent-chat-stop"
                      onClick={() => void onStop()}
                    >
                      Stop
                    </InputGroupButton>
                  ) : null}
                  <InputGroupButton
                    type="submit"
                    variant="default"
                    size="sm"
                    disabled={draft.trim().length === 0 || !canSend}
                    className="max-w-full"
                    data-testid="agent-chat-send"
                  >
                    <span className="truncate">
                      {selectedRunning
                        ? "Queue"
                        : canSend
                          ? selectedProvider?.available
                            ? `Send to ${providerName} · ${modelName}`
                            : `Record blocked · ${providerName}`
                          : "Choose a model"}
                    </span>
                  </InputGroupButton>
                </div>
              </InputGroupAddon>
            </InputGroup>
            {selectedProvider && !selectedProvider.available && selectedProvider.reason ? (
              <p className="mt-2 text-sm text-muted-foreground">{selectedProvider.reason}</p>
            ) : null}
            {selectedProvider?.available && selectedProvider.kind === "coding-agent" ? (
              <p
                className="mt-2 text-xs text-muted-foreground"
                data-testid="agent-chat-credential-source"
              >
                {selectedProvider.credentialSource === "org_vault"
                  ? "Credentials: org vault"
                  : selectedProvider.credentialSource === "host_env"
                    ? "Credentials: using host credentials"
                    : (selectedProvider.reason ??
                      "This agent uses its own login on this server. Sign in with that agent login if a turn asks for authentication.")}
              </p>
            ) : null}
          </form>
        </section>

        <aside
          className="flex min-h-0 flex-col overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10"
          data-testid="agent-chat-changes"
        >
          <AgentChatWorkspacePane
            session={selected}
            canRunShell={canRunShell}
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
                        onChange={(event) =>
                          setDiffLayout(event.target.value as AgentChatDiffLayout)
                        }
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
                    {(checkpointView !== "latest" || selected?.checkpointRef) &&
                    !selectedRunning ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="agent-chat-revert-turn"
                        disabled={busy}
                        onClick={() => void onRevertTurn()}
                      >
                        Revert text changes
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
          {selected?.repository?.repositoryId ? (
            <div className="max-h-56 min-h-0 shrink overflow-y-auto">
              <form
                className="flex flex-col gap-1 border-t p-2"
                data-testid="agent-chat-repo-commands"
                onSubmit={(event) => {
                  event.preventDefault();
                  const repositoryId = selected.repository?.repositoryId;
                  if (!repositoryId) return;
                  void setManagedAgentChatRepositoryCommands({
                    repositoryId,
                    setupCommand,
                    checkCommand,
                    startCommand,
                  })
                    .then(() =>
                      setManagedAgentChatRepositoryIncludePaths({
                        repositoryId,
                        includePaths: includePathsText,
                      })
                    )
                    .catch((err: unknown) => {
                      setError(err instanceof Error ? err.message : "Could not store commands");
                    });
                }}
              >
                <input
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  placeholder="Setup command stored by the org"
                  value={setupCommand}
                  onChange={(event) => setSetupCommand(event.target.value)}
                />
                <input
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  placeholder="Check command stored by the org"
                  value={checkCommand}
                  onChange={(event) => setCheckCommand(event.target.value)}
                />
                <input
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  placeholder="Start command stored by the org"
                  value={startCommand}
                  onChange={(event) => setStartCommand(event.target.value)}
                  data-testid="agent-chat-start-command"
                />
                <textarea
                  className="min-h-12 rounded-md border bg-background px-2 py-1 text-xs"
                  placeholder="Files to copy from the org base, one relative path per line (for example .env.local). Copied only; never run."
                  value={includePathsText}
                  onChange={(event) => setIncludePathsText(event.target.value)}
                  data-testid="agent-chat-include-paths"
                />
                <Button type="submit" size="sm" variant="outline">
                  Save commands
                </Button>
              </form>
              <form
                className="flex flex-col gap-1 border-t p-2"
                data-testid="agent-chat-repo-mcp"
                onSubmit={(event) => {
                  event.preventDefault();
                  const repositoryId = selected.repository?.repositoryId;
                  if (!repositoryId) return;
                  const target = mcpUrlOrCommand.trim();
                  const mcpServers =
                    mcpName.trim() && target
                      ? [
                          target.startsWith("http://") || target.startsWith("https://")
                            ? { name: mcpName.trim(), url: target }
                            : { name: mcpName.trim(), command: target },
                        ]
                      : [];
                  void setManagedAgentChatRepositoryMcp({
                    repositoryId,
                    mcpServers,
                    skillPaths: skillPathsText
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                    skillAllowlist: skillAllowlistText
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                  }).catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : "Could not store MCP servers");
                  });
                }}
              >
                <p className="text-xs text-muted-foreground">
                  Customer MCP servers stay Outside gateway. ClawQL does not enforce NativeToolGate
                  on a server the gateway never saw. A command must name a program on PATH, with no
                  shell metacharacters. Commands and skill paths are stored by the org and never
                  read from the checkout. Skills stay hidden from launch nav.
                </p>
                <input
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  placeholder="MCP server name"
                  value={mcpName}
                  onChange={(event) => setMcpName(event.target.value)}
                />
                <input
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  placeholder="MCP URL or command"
                  value={mcpUrlOrCommand}
                  onChange={(event) => setMcpUrlOrCommand(event.target.value)}
                />
                <textarea
                  className="min-h-12 rounded-md border bg-background px-2 py-1 text-xs"
                  placeholder="Skill paths, one per line"
                  value={skillPathsText}
                  onChange={(event) => setSkillPathsText(event.target.value)}
                />
                <textarea
                  className="min-h-12 rounded-md border bg-background px-2 py-1 text-xs"
                  placeholder="Absolute skill allowlist prefixes, one per line"
                  value={skillAllowlistText}
                  onChange={(event) => setSkillAllowlistText(event.target.value)}
                />
                <Button type="submit" size="sm" variant="outline">
                  Save MCP and skills
                </Button>
              </form>
            </div>
          ) : null}
        </aside>
      </div>
    </PageChrome>
  );
}

function ThreadMessage({
  message,
  agentLabel,
}: {
  message: ManagedAgentChatSession["messages"][number];
  agentLabel: string;
}) {
  if (message.role === "operator") {
    return (
      <Message align="end" className="ms-auto max-w-[min(100%,40rem)]">
        <MessageContent>
          <Bubble align="end" variant="secondary">
            <BubbleContent className="whitespace-pre-wrap">{message.text}</BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  if (message.role === "system") {
    return (
      <Message align="start">
        <MessageContent>
          <Bubble variant="outline">
            <BubbleContent className="whitespace-pre-wrap text-muted-foreground">
              {message.text}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  return (
    <Message align="start" className="max-w-[min(100%,42rem)]">
      <MessageAvatar>
        <Avatar size="sm">
          <AvatarFallback>{agentLabel.slice(0, 1)}</AvatarFallback>
        </Avatar>
      </MessageAvatar>
      <MessageContent>
        <MessageHeader className="px-0">{agentLabel}</MessageHeader>
        <Bubble variant="ghost" className="max-w-full">
          <BubbleContent className="whitespace-pre-wrap px-0">{message.text}</BubbleContent>
        </Bubble>
        <MessageFooter className="px-0">
          <CopyReply text={message.text} />
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}

function CopyReply({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={copied ? "Copied" : "Copy reply"}
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => setCopied(true))
          .catch(() => undefined);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

function GovernanceSummary({ session }: { session: ManagedAgentChatSession }) {
  const summary = governanceSummaryFromSession(session);
  const total =
    summary.parked + summary.blocked + summary.flagged + summary.allowed + summary.outsideGateway;
  if (total === 0 && !session.pendingPermission) return null;
  return (
    <div
      className="flex flex-wrap gap-3 border-b px-4 py-2 text-xs text-muted-foreground"
      data-testid="agent-chat-governance-summary"
    >
      <span>Parked {summary.parked}</span>
      <span>Blocked {summary.blocked}</span>
      <span>Flagged {summary.flagged}</span>
      <span>Allowed {summary.allowed}</span>
      {summary.outsideGateway > 0 ? (
        <span data-testid="agent-chat-outside-gateway-count">
          Outside gateway {summary.outsideGateway}
        </span>
      ) : null}
    </div>
  );
}

function WorkLog({
  activity,
  running,
}: {
  activity: readonly ManagedAgentChatActivity[];
  running: boolean;
}) {
  return (
    <div data-testid="agent-chat-work-log">
      <Trace>
        <TraceLine status={running ? "running" : undefined}>
          <TraceTitle>Work log</TraceTitle>
        </TraceLine>
        {activity.length === 0 && running ? (
          <TraceLine status="running">
            <TraceIcon>
              <Loader2Icon className="animate-spin" />
            </TraceIcon>
            <TraceTitle>Working</TraceTitle>
          </TraceLine>
        ) : null}
        {groupActivity(activity).map((row, index, rows) => (
          <ActivityTrace key={row.id} row={row} running={running && index === rows.length - 1} />
        ))}
      </Trace>
    </div>
  );
}

function groupActivity(activity: readonly ManagedAgentChatActivity[]): ManagedAgentChatActivity[] {
  const grouped: ManagedAgentChatActivity[] = [];
  for (const row of activity) {
    const previous = grouped[grouped.length - 1];
    if (row.kind === "thought" && previous?.kind === "thought") {
      grouped[grouped.length - 1] = {
        ...previous,
        detail: `${previous.detail}${row.detail}`,
      };
      continue;
    }
    grouped.push({ ...row });
  }
  return grouped;
}

function ActivityGovernance({ row }: { row: ManagedAgentChatActivity }) {
  const badge = policyBadgeLabel(row.policyDecision);
  const taintCopy = taintAlertCopy(row.taintLabels);
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-2 text-xs"
      data-testid="agent-chat-row-gov"
    >
      {badge && row.policyDecision ? (
        <Link
          href={ruleHref(row.policyDecision.ruleId)}
          className={cn(
            "rounded border px-1.5 py-0.5 font-medium",
            row.policyDecision.outcome === "allowed" && "border-emerald-300 text-emerald-800",
            row.policyDecision.outcome === "parked" && "border-amber-300 text-amber-900",
            row.policyDecision.outcome === "blocked" && "border-rose-300 text-rose-800"
          )}
          data-testid={`agent-chat-policy-${row.policyDecision.outcome}`}
        >
          {badge}
          {row.policyDecision.ruleId ? ` · ${row.policyDecision.ruleId}` : ""}
        </Link>
      ) : row.kind === "tool" ? (
        <span
          className="rounded border border-dashed border-slate-300 px-1.5 py-0.5 text-slate-500"
          data-testid="agent-chat-policy-outside-gateway"
          title="This ACP tool call did not pass through ClawQL's MCP gateway, so no policy rule decided it."
        >
          Outside gateway
        </span>
      ) : null}
      {row.wormEntryId ? (
        <Link
          href={auditEntryHref(row.wormEntryId)}
          className="text-sky-700 hover:underline"
          data-testid="agent-chat-audit-link"
        >
          Audit
        </Link>
      ) : null}
      {taintCopy ? (
        <span
          className="inline-flex items-center gap-1 text-amber-800"
          data-testid="agent-chat-injection-alert"
        >
          <AlertTriangleIcon className="size-3.5" />
          {taintCopy}
        </span>
      ) : null}
    </div>
  );
}

function ActivityTrace({ row, running }: { row: ManagedAgentChatActivity; running: boolean }) {
  const status = running ? "running" : undefined;
  const icon =
    row.kind === "thought" ? (
      <BrainIcon />
    ) : row.kind === "tool" ? (
      <WrenchIcon />
    ) : running ? (
      <Loader2Icon className="animate-spin" />
    ) : (
      <ShieldIcon />
    );
  const detail = row.detail && row.detail !== row.title ? row.detail : "";
  const [open, setOpen] = useState(row.kind === "thought");

  if (!detail) {
    return (
      <div>
        <TraceLine status={status}>
          {icon ? <TraceIcon>{icon}</TraceIcon> : null}
          <TraceTitle>{row.title}</TraceTitle>
        </TraceLine>
        <ActivityGovernance row={row} />
      </div>
    );
  }

  return (
    <div>
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status={status}>
            {icon ? <TraceIcon>{icon}</TraceIcon> : null}
            <TraceTitle>{row.title}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <p className="whitespace-pre-wrap text-sm">{detail}</p>
        </TraceCollapsibleContent>
      </TraceCollapsible>
      <ActivityGovernance row={row} />
    </div>
  );
}

function QueueTrace({ queued }: { queued: NonNullable<ManagedAgentChatSession["queued"]> }) {
  return (
    <div data-testid="agent-chat-queue">
      <Trace>
        <TraceLine status="pending">
          <TraceTitle>Up next</TraceTitle>
        </TraceLine>
        {queued.map((item, index) => (
          <TraceLine key={item.id} status="pending">
            <TraceTitle>
              {index + 1}. {item.text}
            </TraceTitle>
          </TraceLine>
        ))}
      </Trace>
    </div>
  );
}

function ChangeTree({
  changes,
  openPath,
  onOpen,
}: {
  changes: readonly ManagedAgentChatChange[];
  openPath: string | null;
  onOpen: (path: string) => void;
}) {
  const groups = groupChanges(changes);
  return (
    <div className="flex flex-col gap-1">
      {groups.map((group) =>
        group.folder ? (
          <Collapsible key={group.folder} defaultOpen>
            <CollapsibleTrigger className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs hover:bg-muted">
              <FolderIcon className="size-3.5" />
              <span className="truncate">{group.folder}</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="ps-3">
              {group.files.map((change) => (
                <FileRow
                  key={change.path}
                  change={change}
                  active={openPath === change.path}
                  onOpen={onOpen}
                />
              ))}
            </CollapsibleContent>
          </Collapsible>
        ) : (
          group.files.map((change) => (
            <FileRow
              key={change.path}
              change={change}
              active={openPath === change.path}
              onOpen={onOpen}
            />
          ))
        )
      )}
    </div>
  );
}

function FileRow({
  change,
  active,
  onOpen,
}: {
  change: ManagedAgentChatChange;
  active: boolean;
  onOpen: (path: string) => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs",
        active ? "bg-muted" : "hover:bg-muted/60"
      )}
      onClick={() => onOpen(change.path)}
    >
      <FileIcon className="size-3.5 shrink-0" />
      <span className="truncate">
        {changeStatusLabel(change.status, change.renamedFrom)} · {fileName(change.path)}
        {change.kind && change.kind !== "text" ? ` · ${change.kind}` : ""}
        {change.authoredBy === "person" ? " · person" : ""}
      </span>
    </button>
  );
}

function ChangeDiff({
  change,
  layout,
}: {
  change: ManagedAgentChatChange;
  layout: AgentChatDiffLayout;
}) {
  const lines = prepareDiffLines(change.diff.replace(/\n$/, ""), {
    layout,
    kind: change.kind ?? "text",
  });
  return (
    <CodeBlock size="sm" className="mt-3 max-h-80" data-testid="agent-chat-change-diff">
      <CodeBlockHeader>
        <CodeBlockTitle>
          {changeStatusLabel(change.status, change.renamedFrom)} · {change.path}
        </CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={change.diff} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers>
        {layout === "split"
          ? lines.map((line, index) => (
              <CodeBlockLine key={index} variant="default">
                <span className="grid grid-cols-2 gap-2">
                  <span
                    className={
                      line.left !== undefined && line.right === undefined
                        ? "text-destructive"
                        : undefined
                    }
                  >
                    {line.left ??
                      (line.kind === "meta" || line.kind === "placeholder" ? line.text : "")}
                  </span>
                  <span
                    className={
                      line.right !== undefined && line.left === undefined
                        ? "text-emerald-700"
                        : undefined
                    }
                  >
                    {line.right ??
                      (line.kind === "meta" || line.kind === "placeholder" ? line.text : "")}
                  </span>
                </span>
              </CodeBlockLine>
            ))
          : lines.map((line, index) => (
              <CodeBlockLine
                key={index}
                variant={
                  line.kind === "add" ? "added" : line.kind === "remove" ? "removed" : "default"
                }
              >
                {line.text}
              </CodeBlockLine>
            ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

function groupChanges(changes: readonly ManagedAgentChatChange[]) {
  const folders = new Map<string, ManagedAgentChatChange[]>();
  const root: ManagedAgentChatChange[] = [];
  for (const change of changes) {
    const slash = change.path.indexOf("/");
    if (slash === -1) {
      root.push(change);
      continue;
    }
    const folder = change.path.slice(0, slash);
    const list = folders.get(folder) ?? [];
    list.push(change);
    folders.set(folder, list);
  }
  return [
    ...(root.length ? [{ folder: "", files: root }] : []),
    ...[...folders.entries()].map(([folder, files]) => ({ folder, files })),
  ];
}

function fileName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

function sessionLabel(session: ManagedAgentChatSession): string {
  const provider = session.providerLabel ?? session.codingAgent;
  const model = session.modelId;
  if (provider && model) return `${provider} · ${model}`;
  if (provider) return provider;
  return "Provider not recorded";
}

function turnCheckpointOptions(
  session: ManagedAgentChatSession | null
): readonly { id: string; label: string }[] {
  if (!session) return [];
  const rows: { id: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const item of session.activity ?? []) {
    const ref = item.checkpointRef?.trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const when = item.at ? new Date(item.at).toLocaleString() : ref;
    rows.push({ id: ref, label: when });
  }
  const tip = session.checkpointRef?.trim();
  if (tip && !seen.has(tip)) {
    rows.push({ id: tip, label: "Session tip" });
  }
  return rows;
}

function statusLabel(status: ManagedAgentChatSession["status"]): string {
  if (status === "waiting_approval") return "Waiting on a person";
  if (status === "blocked") return "Blocked";
  if (status === "working") return "Working";
  if (status === "done") return "Done";
  return "Idle";
}

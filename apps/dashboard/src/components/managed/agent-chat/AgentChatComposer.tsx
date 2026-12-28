"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon, PaperclipIcon, XIcon } from "lucide-react";

import {
  SUPPORTED_DOCUMENT_ACCEPT_ATTR,
  SUPPORTED_DOCUMENT_LABELS_TEXT,
} from "@/lib/managed/document-upload-types";
import { OPENCLAW_MCP_SELECTION_NOTE } from "@/lib/managed/agent-chat-openclaw-mcp";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import {
  addManagedAgentChatRepository,
  fetchManagedAgentChatRepositories,
} from "@/lib/managed/client";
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

export function AgentChatComposer() {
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
    newThreadMemoryEnabled,
    setNewThreadMemoryEnabled,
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
    hostExecution,
    computers,
    runnerId,
    setRunnerId,
    projectId,
    setProjectId,
    computerStatus,
    threadLocked,
    onRequestPullRequest,
    attachments,
    attachmentsReady,
    onAttachFiles,
    onRemoveAttachment,
  } = useAgentChatPageModel();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerFormRef = useRef<HTMLFormElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [keyboardInsetPx, setKeyboardInsetPx] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const updateInset = () => {
      const overlap = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setKeyboardInsetPx(overlap > 80 ? overlap : 0);
    };
    updateInset();
    vv.addEventListener("resize", updateInset);
    vv.addEventListener("scroll", updateInset);
    return () => {
      vv.removeEventListener("resize", updateInset);
      vv.removeEventListener("scroll", updateInset);
    };
  }, []);

  return (
    <form
      ref={composerFormRef}
      style={
        keyboardInsetPx > 0
          ? { paddingBottom: `calc(0.75rem + ${keyboardInsetPx}px)` }
          : { paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }
      }
      className={cn(
        "min-w-0 shrink-0 overflow-x-hidden border-t bg-card p-3 transition-colors",
        dragActive ? "bg-amber-50/70" : null
      )}
      data-testid="agent-chat-composer-dropzone"
      onDragOver={(event) => {
        event.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragActive(false);
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length > 0) void onAttachFiles(files);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void onSend();
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={SUPPORTED_DOCUMENT_ACCEPT_ATTR}
        className="sr-only"
        data-testid="agent-chat-attach-input"
        aria-label={`Attach ${SUPPORTED_DOCUMENT_LABELS_TEXT}`}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) void onAttachFiles(files);
          event.target.value = "";
        }}
      />
      {attachments.length > 0 ? (
        <ul className="mb-2 flex flex-wrap gap-1.5" data-testid="agent-chat-attachments">
          {attachments.map((att) => (
            <li
              key={att.id}
              data-testid={`agent-chat-attachment-${att.status}`}
              className={cn(
                "flex max-w-full flex-col gap-0.5 rounded-md border px-2 py-1 text-xs",
                att.status === "failed"
                  ? "border-destructive/40 bg-destructive/5 text-destructive"
                  : att.needsTextRecognition
                    ? "border-amber-300 bg-amber-50 text-amber-950"
                    : "border-border bg-muted/40 text-foreground"
              )}
            >
              <div className="flex items-center gap-1.5">
                <span className="max-w-[14rem] truncate font-medium">{att.filename}</span>
                <span className="text-[11px] text-muted-foreground">
                  {att.status === "uploading"
                    ? "uploading"
                    : att.status === "reading"
                      ? "reading"
                      : att.status === "failed"
                        ? "failed"
                        : att.needsTextRecognition
                          ? "Needs text recognition"
                          : "ready"}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${att.filename}`}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center text-muted-foreground hover:text-foreground"
                  onClick={() => onRemoveAttachment(att.id)}
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              </div>
              {att.error ? <p className="text-[11px]">{att.error}</p> : null}
              {att.notice ? (
                <p
                  className="text-[11px] text-amber-900"
                  data-testid="agent-chat-attachment-notice"
                >
                  {att.notice}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <InputGroup className="h-auto items-stretch" data-testid="agent-chat-target">
        <InputGroupAddon align="block-start" className="justify-between">
          <p className="text-sm font-medium text-foreground" data-testid="agent-chat-talking-to">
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
        {composingNew && codingAgentSelected && !hostExecution ? (
          <div
            className="mb-2 flex flex-wrap items-end gap-2 px-0.5"
            data-testid="agent-chat-computer-picker"
          >
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground sm:min-w-[12rem]">
              Computer
              <select
                className="min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                data-testid="agent-chat-computer"
                value={runnerId}
                onChange={(event) => {
                  setRunnerId(event.target.value);
                  setProjectId("");
                }}
              >
                <option value="">Choose a computer</option>
                {computers
                  .filter((row) => row.mine)
                  .map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.label}
                      {row.capabilities?.sandbox === "none" ? " · Not sandboxed" : ""}
                    </option>
                  ))}
              </select>
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground sm:min-w-[12rem]">
              Project
              <select
                className="min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                data-testid="agent-chat-project"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                <option value="">No project</option>
                {(computers.find((row) => row.id === runnerId)?.capabilities?.projects ?? []).map(
                  (project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  )
                )}
              </select>
            </label>
            {computerStatus ? (
              <p
                className="w-full text-xs text-muted-foreground"
                data-testid="agent-chat-computer-status"
              >
                {computerStatus}
              </p>
            ) : null}
          </div>
        ) : null}
        {composingNew && codingAgentSelected && hostExecution ? (
          <div
            className="mb-2 flex flex-wrap items-end gap-2 px-0.5"
            data-testid="agent-chat-repository-picker"
          >
            <label
              className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground sm:min-w-[12rem]"
              htmlFor="agent-chat-repo"
            >
              Repository
              <input
                id="agent-chat-repo"
                data-testid="agent-chat-repo"
                list="agent-chat-repo-choices"
                className="min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                value={repoFullName}
                onChange={(event) => {
                  const value = event.target.value;
                  setRepoFullName(value);
                  const match = repoChoices.find((row) => row.fullName === value.trim());
                  if (match?.defaultBranch) setRepoRef(match.defaultBranch);
                  setRepoId(match?.id ?? null);
                }}
              />
            </label>
            <datalist id="agent-chat-repo-choices">
              {repoChoices.map((row) => (
                <option
                  key={row.id ?? `${row.source}-${row.fullName}`}
                  value={row.fullName}
                  label={
                    row.source === "registry" ? `${row.fullName} (org)` : `${row.fullName} (add)`
                  }
                />
              ))}
            </datalist>
            <label
              className="flex flex-col gap-1 text-xs text-muted-foreground"
              htmlFor="agent-chat-repo-ref"
            >
              Branch
              <input
                id="agent-chat-repo-ref"
                data-testid="agent-chat-repo-ref"
                className="h-8 w-36 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                value={repoRef}
                onChange={(event) => setRepoRef(event.target.value)}
              />
            </label>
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
            src={
              visualReplyPng.startsWith("data:")
                ? visualReplyPng
                : `data:image/png;base64,${visualReplyPng}`
            }
          />
        ) : null}
        <label
          className="w-full px-3 pt-1 text-left text-xs text-muted-foreground"
          htmlFor="agent-chat-composer"
        >
          Message
        </label>
        <InputGroupTextarea
          id="agent-chat-composer"
          data-testid="agent-chat-composer"
          className="mx-3 mb-1 min-h-20 w-[calc(100%-1.5rem)] rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-none"
          value={draft}
          onFocus={() => {
            window.setTimeout(() => {
              composerFormRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
            }, 150);
          }}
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
        <div className="flex w-full flex-wrap items-center justify-start gap-3 px-3">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-chat-dictate"
            onClick={() => {
              const speechWindow = window as Window & {
                SpeechRecognition?: new () => {
                  onresult:
                    | ((event: { results: ArrayLike<ArrayLike<{ transcript?: string }>> }) => void)
                    | null;
                  start: () => void;
                };
                webkitSpeechRecognition?: new () => {
                  onresult:
                    | ((event: { results: ArrayLike<ArrayLike<{ transcript?: string }>> }) => void)
                    | null;
                  start: () => void;
                };
              };
              const Speech = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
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
          <label className="text-xs text-muted-foreground">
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
        </div>
        <InputGroupAddon align="block-end" className="flex-wrap justify-between gap-2">
          <div className="flex w-full flex-col gap-1 md:flex-row md:items-center md:gap-2">
            <p className="text-xs text-muted-foreground" data-testid="agent-chat-agent-model-label">
              Agent and model
            </p>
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
                  {providers.map((provider) => (
                    <DropdownMenuItem
                      key={provider.id}
                      disabled={
                        provider.models.length === 0 &&
                        !(provider.kind === "cloud-model" && provider.available)
                      }
                      data-testid={`agent-chat-provider-option-${provider.id}`}
                      onClick={() => {
                        setProviderId(provider.id);
                        setModelId(provider.models[0] ?? "");
                      }}
                    >
                      {provider.available ? provider.label : `${provider.label} — unavailable`}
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
              {selectedProvider?.kind === "cloud-model" && selectedProvider.available ? (
                <input
                  type="text"
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                  placeholder="Model name"
                  data-testid="agent-chat-cloud-model-name"
                  className="h-8 min-w-36 rounded-md border bg-background px-2 text-sm"
                  disabled={threadLocked}
                />
              ) : null}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <InputGroupButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              title={`Attach ${SUPPORTED_DOCUMENT_LABELS_TEXT}`}
              data-testid="agent-chat-attach-button"
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon className="h-4 w-4" />
              <span className="sr-only">Attach document</span>
            </InputGroupButton>
            {composingNew || !selected ? (
              <label
                className="mr-1 flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
                data-testid="agent-chat-new-thread-memory-toggle-label"
              >
                <input
                  type="checkbox"
                  checked={newThreadMemoryEnabled}
                  disabled={busy}
                  data-testid="agent-chat-memory-toggle"
                  onChange={(event) => setNewThreadMemoryEnabled(event.target.checked)}
                />
                <span>Memory</span>
              </label>
            ) : null}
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
              disabled={draft.trim().length === 0 || !canSend || !attachmentsReady}
              className="min-h-11 max-w-full px-3 font-medium"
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
        <p className="mt-2 text-sm text-muted-foreground">
          {selectedProvider.reason === "Add your API key" ? (
            <>
              Add your API key.{" "}
              <a href="/connections" className="text-sky-700 hover:underline">
                Connections
              </a>
            </>
          ) : (
            selectedProvider.reason
          )}
        </p>
      ) : null}
      {selectedProvider?.kind === "cloud-model" &&
      selectedProvider.available &&
      selectedProvider.reason ? (
        <p className="mt-2 text-sm text-muted-foreground">{selectedProvider.reason}</p>
      ) : null}
      {selectedProvider?.id === "openclaw" ? (
        <p
          className="mt-2 text-sm text-muted-foreground"
          data-testid="agent-chat-openclaw-mcp-note"
        >
          {OPENCLAW_MCP_SELECTION_NOTE}
        </p>
      ) : null}
      {selectedProvider?.available && selectedProvider.kind === "coding-agent" ? (
        <p
          className="mt-2 text-xs text-muted-foreground"
          data-testid="agent-chat-credential-source"
        >
          {selectedProvider.credentialSource === "org_vault"
            ? "Credentials: org vault"
            : selectedProvider.credentialSource === "host_env"
              ? "Credentials: using server credentials"
              : (selectedProvider.reason ??
                "This agent uses its own login on this server. Sign in with that agent login if a turn asks for authentication.")}
        </p>
      ) : null}
    </form>
  );
}

"use client";

import { createContext, useContext, type Dispatch, type SetStateAction } from "react";

import type { AgentChatDiffLayout } from "@/lib/managed/agent-chat-diff-view";
import type {
  ManagedAgentChatChange,
  ManagedAgentChatDiffScope,
  ManagedAgentChatGuestLink,
  ManagedAgentChatProvider,
  ManagedAgentChatRepository,
  ManagedAgentChatRevertPreviewFile,
  ManagedAgentChatSession,
  ManagedPairedComputer,
} from "@/lib/managed/client";

export type AgentChatPendingConfirm = null | {
  readonly kind: "archive" | "delete" | "revert";
  readonly sessionId: string;
  readonly message: string;
  readonly checkpointRef?: string;
  readonly files?: readonly ManagedAgentChatRevertPreviewFile[];
  readonly warning?: string | null;
};

export type AgentChatSaveMemoryDraft = null | {
  readonly sessionId: string;
  readonly title: string;
  readonly content: string;
  readonly visibility: "private" | "org";
  readonly localOnly: boolean;
};

export type AgentChatSavedMemoryNotice = null | {
  readonly path: string;
  readonly title: string;
  readonly localOnly: boolean;
};

export type AgentChatAttachmentStatus = "uploading" | "reading" | "ready" | "failed";

export type AgentChatAttachment = {
  readonly id: string;
  readonly filename: string;
  readonly status: AgentChatAttachmentStatus;
  readonly notePath?: string;
  readonly error?: string;
  readonly notice?: string;
  readonly needsTextRecognition?: boolean;
};

export type AgentChatPageModel = {
  readonly managedSession: { readonly role: string };
  readonly canRunShell: boolean;
  readonly hostExecution: boolean;
  readonly sessions: ManagedAgentChatSession[];
  readonly setSessions: Dispatch<SetStateAction<ManagedAgentChatSession[]>>;
  readonly providers: ManagedAgentChatProvider[];
  readonly providerId: string;
  readonly setProviderId: Dispatch<SetStateAction<string>>;
  readonly modelId: string;
  readonly setModelId: Dispatch<SetStateAction<string>>;
  readonly repoFullName: string;
  readonly setRepoFullName: Dispatch<SetStateAction<string>>;
  readonly repoRef: string;
  readonly setRepoRef: Dispatch<SetStateAction<string>>;
  readonly repoId: string | null;
  readonly setRepoId: Dispatch<SetStateAction<string | null>>;
  readonly repoChoices: readonly ManagedAgentChatRepository[];
  readonly setRepoChoices: Dispatch<SetStateAction<readonly ManagedAgentChatRepository[]>>;
  readonly addingRepo: boolean;
  readonly setAddingRepo: Dispatch<SetStateAction<boolean>>;
  readonly changeAgent: boolean;
  readonly setChangeAgent: Dispatch<SetStateAction<boolean>>;
  readonly selectedId: string | null;
  readonly setSelectedId: Dispatch<SetStateAction<string | null>>;
  readonly draft: string;
  readonly setDraft: Dispatch<SetStateAction<string>>;
  readonly busy: boolean;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly error: string | null;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly loading: boolean;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly composingNew: boolean;
  readonly setComposingNew: Dispatch<SetStateAction<boolean>>;
  readonly openChange: string | null;
  readonly setOpenChange: Dispatch<SetStateAction<string | null>>;
  readonly checkpointView: string | "latest";
  readonly setCheckpointView: Dispatch<SetStateAction<string | "latest">>;
  readonly diffScope: ManagedAgentChatDiffScope;
  readonly setDiffScope: Dispatch<SetStateAction<ManagedAgentChatDiffScope>>;
  readonly diffLayout: AgentChatDiffLayout;
  readonly setDiffLayout: Dispatch<SetStateAction<AgentChatDiffLayout>>;
  readonly hideWhitespace: boolean;
  readonly setHideWhitespace: Dispatch<SetStateAction<boolean>>;
  readonly personOnly: boolean;
  readonly setPersonOnly: Dispatch<SetStateAction<boolean>>;
  readonly scopedChanges: readonly ManagedAgentChatChange[] | null;
  readonly changesTruncated: boolean;
  readonly changesFallbackNote: string | null;
  readonly includeArchived: boolean;
  readonly setIncludeArchived: Dispatch<SetStateAction<boolean>>;
  readonly guestLinks: readonly ManagedAgentChatGuestLink[];
  readonly setGuestLinks: Dispatch<SetStateAction<readonly ManagedAgentChatGuestLink[]>>;
  readonly guestTtlHours: string;
  readonly setGuestTtlHours: Dispatch<SetStateAction<string>>;
  readonly guestShareUrl: string | null;
  readonly setGuestShareUrl: Dispatch<SetStateAction<string | null>>;
  readonly renamingId: string | null;
  readonly setRenamingId: Dispatch<SetStateAction<string | null>>;
  readonly renameDraft: string;
  readonly setRenameDraft: Dispatch<SetStateAction<string>>;
  readonly sessionQuery: string;
  readonly setSessionQuery: Dispatch<SetStateAction<string>>;
  readonly pendingConfirm: AgentChatPendingConfirm;
  readonly setPendingConfirm: Dispatch<SetStateAction<AgentChatPendingConfirm>>;
  readonly diffComments: Record<string, string>;
  readonly setDiffComments: Dispatch<SetStateAction<Record<string, string>>>;
  readonly rerunPrompt: string | null;
  readonly setRerunPrompt: Dispatch<SetStateAction<string | null>>;
  readonly pane: "changes" | "files" | "terminal" | "preview";
  readonly setPane: Dispatch<SetStateAction<"changes" | "files" | "terminal" | "preview">>;
  readonly visualReplyPng: string | null;
  readonly setVisualReplyPng: Dispatch<SetStateAction<string | null>>;
  readonly boardOpen: boolean;
  readonly setBoardOpen: Dispatch<SetStateAction<boolean>>;
  readonly phoneThreadOpen: boolean;
  readonly setPhoneThreadOpen: Dispatch<SetStateAction<boolean>>;
  readonly phoneSurface: "chat" | "workspace";
  readonly setPhoneSurface: Dispatch<SetStateAction<"chat" | "workspace">>;
  readonly selected: ManagedAgentChatSession | null;
  readonly partialReply: string | null;
  readonly selectedRunning: boolean;
  readonly selectedHostBadge: string | null;
  readonly anyRunning: boolean;
  readonly anyProviderAvailable: boolean;
  readonly selectedProvider: ManagedAgentChatProvider | null;
  readonly modelChoices: readonly string[];
  readonly codingAgentSelected: boolean;
  readonly needsRepository: boolean;
  readonly repositoryReady: boolean;
  readonly computers: readonly ManagedPairedComputer[];
  readonly runnerId: string;
  readonly setRunnerId: Dispatch<SetStateAction<string>>;
  readonly projectId: string;
  readonly setProjectId: Dispatch<SetStateAction<string>>;
  readonly computerStatus: string | null;
  readonly threadLocked: boolean;
  readonly onRequestPullRequest: () => Promise<void>;
  readonly boundModelId: string;
  readonly canSend: boolean;
  readonly activity: NonNullable<ManagedAgentChatSession["activity"]>;
  readonly queued: NonNullable<ManagedAgentChatSession["queued"]>;
  readonly turnCheckpoints: readonly { id: string; label: string }[];
  readonly changes: readonly ManagedAgentChatChange[];
  readonly openDiff: ManagedAgentChatChange | null;
  readonly providerName: string;
  readonly modelName: string;
  readonly onRenameSession: (session: ManagedAgentChatSession, title: string) => Promise<void>;
  readonly onArchiveSession: (session: ManagedAgentChatSession) => Promise<void>;
  readonly onDeleteSession: (session: ManagedAgentChatSession) => Promise<void>;
  readonly onForkSession: (session: ManagedAgentChatSession, handoff?: boolean) => Promise<void>;
  readonly onDelegateSession: (session: ManagedAgentChatSession) => Promise<void>;
  readonly onRevertTurn: () => Promise<void>;
  readonly onSend: () => Promise<void>;
  readonly onStop: () => Promise<void>;
  readonly onDecide: (
    decision: "allow-once" | "reject-once",
    session?: ManagedAgentChatSession
  ) => Promise<void>;
  readonly onAcceptGitConfig: () => Promise<void>;
  readonly newThreadMemoryEnabled: boolean;
  readonly setNewThreadMemoryEnabled: Dispatch<SetStateAction<boolean>>;
  readonly onToggleMemory: (enabled: boolean) => Promise<void>;
  readonly saveMemoryDraft: AgentChatSaveMemoryDraft;
  readonly setSaveMemoryDraft: Dispatch<SetStateAction<AgentChatSaveMemoryDraft>>;
  readonly savedMemoryNotice: AgentChatSavedMemoryNotice;
  readonly setSavedMemoryNotice: Dispatch<SetStateAction<AgentChatSavedMemoryNotice>>;
  readonly onOpenSaveToMemory: (message: ManagedAgentChatSession["messages"][number]) => void;
  readonly onConfirmSaveToMemory: () => Promise<void>;
  readonly attachments: readonly AgentChatAttachment[];
  readonly attachmentsReady: boolean;
  readonly onAttachFiles: (files: readonly File[]) => Promise<void>;
  readonly onRemoveAttachment: (id: string) => void;
};

const AgentChatPageModelContext = createContext<AgentChatPageModel | null>(null);

export const AgentChatPageModelProvider = AgentChatPageModelContext.Provider;

export function useAgentChatPageModel(): AgentChatPageModel {
  const value = useContext(AgentChatPageModelContext);
  if (!value) {
    throw new Error("Agent Chat page model is missing");
  }
  return value;
}

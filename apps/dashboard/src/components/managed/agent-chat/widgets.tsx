"use client";

import Link from "next/link";
import {
  AlertTriangleIcon,
  BrainIcon,
  CheckIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  Loader2Icon,
  ShieldIcon,
  WrenchIcon,
} from "lucide-react";
import { memo, useEffect, useState } from "react";

import { MarkdownMessage } from "@/components/managed/agent-chat/MarkdownMessage";
import {
  auditEntryHref,
  governanceSummaryFromSession,
  heuristicTaintLabel,
  policyBadgeLabel,
  ruleHref,
  taintAlertCopy,
} from "@/lib/managed/agent-chat-governance-view";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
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
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message";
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
  memorySourceHref,
  NOTES_GIVEN_TO_MODEL_LABEL,
  sourcesToggleLabel,
} from "@/lib/managed/agent-chat-sources-view";
import type {
  ManagedAgentChatActivity,
  ManagedAgentChatChange,
  ManagedAgentChatMessage,
  ManagedAgentChatSession,
} from "@/lib/managed/client";
import { cn } from "@/lib/utils";

function TextWithLinks({ text }: { text: string }) {
  return text.split(/(https:\/\/[^\s<>"']+)/).map((part, index) =>
    index % 2 === 1 ? (
      <a
        key={index}
        href={part}
        target="_blank"
        rel="noreferrer"
        className="text-sky-700 underline-offset-2 hover:underline"
      >
        {part}
      </a>
    ) : (
      part
    )
  );
}

type PullRequestApproval = {
  readonly repository: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly string[];
};

function parsePullRequestApproval(raw: string | null | undefined): PullRequestApproval | null {
  if (!raw) return null;
  try {
    const args = JSON.parse(raw) as Partial<PullRequestApproval> & { kind?: string };
    if (args.kind !== "open_pull_request") return null;
    return {
      repository: args.repository ?? "",
      branch: args.branch ?? "",
      base: args.base ?? "",
      title: args.title ?? "",
      body: args.body ?? "",
      files: args.files ?? [],
    };
  } catch {
    return null;
  }
}

/** Everything a person approves when a thread asks to push and open a pull request. */
export function PullRequestApprovalDetails({ argumentsJson }: { argumentsJson?: string | null }) {
  const approval = parsePullRequestApproval(argumentsJson);
  if (!approval) return null;
  const rows: readonly (readonly [string, string])[] = [
    ["Repository", approval.repository],
    ["Branch", `${approval.branch} → ${approval.base}`],
    ["Title", approval.title],
    ["Text", approval.body || "(empty)"],
    [`Files (${approval.files.length})`, approval.files.join("\n")],
  ];
  return (
    <dl
      className="mt-2 grid max-h-64 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 overflow-y-auto text-xs"
      data-testid="agent-chat-pr-approval"
    >
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="font-medium">{label}</dt>
          <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export const ThreadMessage = memo(function ThreadMessage({
  message,
  agentLabel,
  onSaveToMemory,
}: {
  message: ManagedAgentChatMessage;
  agentLabel: string;
  onSaveToMemory?: (message: ManagedAgentChatMessage) => void;
}) {
  const [sourcesOpen, setSourcesOpen] = useState(false);

  if (message.role === "operator") {
    return (
      <Message align="end" className="ms-auto max-w-[min(100%,40rem)]">
        <MessageContent>
          <Bubble align="end" variant="secondary">
            <BubbleContent className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              {message.text}
            </BubbleContent>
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
            <BubbleContent className="whitespace-pre-wrap text-muted-foreground break-words [overflow-wrap:anywhere]">
              <TextWithLinks text={message.text} />
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  const sources = message.sources ?? [];
  const cited = sources.filter((source) => message.text.includes(`[${source.n}]`));
  const readFromScan = (cited.length > 0 ? cited : sources).some((source) => source.fromScan);

  return (
    <Message align="start" className="max-w-[min(100%,42rem)]">
      <MessageAvatar>
        <Avatar size="sm">
          <AvatarFallback>{agentLabel.slice(0, 1)}</AvatarFallback>
        </Avatar>
      </MessageAvatar>
      <MessageContent className="min-w-0">
        <MessageHeader className="px-0">{agentLabel}</MessageHeader>
        <Bubble variant="ghost" className="max-w-full min-w-0">
          <BubbleContent className="min-w-0 px-0">
            <MarkdownMessage messageId={message.id} text={message.text} sources={sources} />
          </BubbleContent>
        </Bubble>
        {sources.length > 0 ? (
          <div className="mt-1.5" data-testid="agent-chat-message-sources">
            <button
              type="button"
              className="inline-flex min-h-11 items-center text-xs font-medium text-muted-foreground hover:text-foreground hover:underline"
              data-testid="agent-chat-sources-toggle"
              aria-expanded={sourcesOpen}
              onClick={() => setSourcesOpen((prev) => !prev)}
            >
              {sourcesToggleLabel(sources.length)}
            </button>
            {readFromScan ? (
              <p className="text-xs text-amber-900" data-testid="agent-chat-scan-notice">
                Read from a scan. Check the original.
              </p>
            ) : null}
            {sourcesOpen ? (
              <div
                className="mt-1.5 rounded-md border bg-muted/30 px-3 py-2 text-xs"
                data-testid="agent-chat-sources-list"
              >
                <p className="font-medium text-foreground">{NOTES_GIVEN_TO_MODEL_LABEL}</p>
                <ul className="mt-1 space-y-1">
                  {sources.map((source) => (
                    <li key={`${message.id}-src-${source.n}`}>
                      <Link
                        href={memorySourceHref(source)}
                        className="inline-flex min-h-11 items-center text-sky-700 hover:underline"
                        data-testid={`agent-chat-source-link-${source.n}`}
                      >
                        [{source.n}] {source.title || source.notePath}
                        {typeof source.page === "number" ? ` · p. ${source.page}` : ""}
                      </Link>
                      {source.snippet ? (
                        <p className="truncate text-muted-foreground">{source.snippet}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        <MessageFooter className="flex flex-wrap items-center gap-2 px-0">
          <CopyReply text={message.text} />
          {onSaveToMemory ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="agent-chat-save-memory"
              onClick={() => onSaveToMemory(message)}
            >
              Save to memory
            </Button>
          ) : null}
        </MessageFooter>
      </MessageContent>
    </Message>
  );
});

export function CopyReply({ text }: { text: string }) {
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

export function GovernanceSummary({ session }: { session: ManagedAgentChatSession }) {
  const summary = governanceSummaryFromSession(session);
  const total =
    summary.parked + summary.blocked + summary.flagged + summary.allowed + summary.outsideGateway;
  if (total === 0 && !session.pendingPermission && session.status !== "blocked") return null;
  return (
    <div className="border-b px-4 py-2" data-testid="agent-chat-governance-summary">
      <div className="flex flex-wrap gap-2">
        <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800">
          <span className="font-semibold tabular-nums">{summary.allowed}</span> Allowed
        </span>
        <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-900">
          <span className="font-semibold tabular-nums">{summary.parked}</span> Parked
        </span>
        <span className="shrink-0 rounded-full bg-rose-50 px-2 py-0.5 text-xs text-rose-800">
          <span className="font-semibold tabular-nums">{summary.blocked}</span> Blocked
        </span>
        <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-900">
          <span className="font-semibold tabular-nums">{summary.flagged}</span> Flagged
        </span>
        {summary.outsideGateway > 0 ? (
          <span
            className="shrink-0 rounded-full border border-dashed border-slate-400 px-2 py-0.5 text-xs text-slate-600"
            data-testid="agent-chat-outside-gateway-count"
          >
            <span className="font-semibold tabular-nums">{summary.outsideGateway}</span> Outside
            gateway
          </span>
        ) : null}
      </div>
      {summary.outsideGateway > 0 ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          Outside gateway means the call did not pass through Ontologiql&apos;s gateway, so nothing
          decided it.
        </p>
      ) : null}
    </div>
  );
}

export function WorkLog({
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

export function groupActivity(
  activity: readonly ManagedAgentChatActivity[]
): ManagedAgentChatActivity[] {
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

export function ActivityGovernance({ row }: { row: ManagedAgentChatActivity }) {
  const badge = policyBadgeLabel(row.policyDecision);
  const taintCopy = taintAlertCopy(row.taintLabels);
  const heuristicLabel = heuristicTaintLabel(row.taintLabels);
  return (
    <div
      className="ml-auto flex shrink-0 items-center gap-2 text-xs"
      data-testid="agent-chat-row-gov"
    >
      {badge && row.policyDecision ? (
        <Link
          href={ruleHref(row.policyDecision.ruleId)}
          title={row.policyDecision.ruleId ?? undefined}
          className={cn(
            "rounded border px-1.5 py-0.5 font-medium",
            row.policyDecision.outcome === "allowed" && "border-emerald-300 text-emerald-800",
            row.policyDecision.outcome === "parked" && "border-amber-300 text-amber-900",
            row.policyDecision.outcome === "blocked" && "border-rose-300 text-rose-800"
          )}
          data-testid={`agent-chat-policy-${row.policyDecision.outcome}`}
        >
          {badge}
        </Link>
      ) : row.kind === "tool" ? (
        <span
          className="rounded border border-dashed border-slate-300 px-1.5 py-0.5 text-slate-500"
          data-testid="agent-chat-policy-outside-gateway"
          title="This ACP tool call did not pass through Ontologiql's MCP gateway, so no policy rule decided it."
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
          {heuristicLabel ? <code>{heuristicLabel}</code> : null}
        </span>
      ) : null}
    </div>
  );
}

export function ActivityTrace({
  row,
  running,
}: {
  row: ManagedAgentChatActivity;
  running: boolean;
}) {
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
      <div className="flex w-full min-w-0 items-center gap-2">
        <TraceLine status={status} className="min-w-0 flex-1">
          {icon ? <TraceIcon>{icon}</TraceIcon> : null}
          <TraceTitle className="truncate">{row.title}</TraceTitle>
        </TraceLine>
        <ActivityGovernance row={row} />
      </div>
    );
  }

  return (
    <div>
      <div className="flex w-full min-w-0 items-center gap-2">
        <TraceCollapsible open={open} onOpenChange={setOpen} className="min-w-0 flex-1">
          <TraceCollapsibleTrigger>
            <TraceLine status={status}>
              {icon ? <TraceIcon>{icon}</TraceIcon> : null}
              <TraceTitle className="truncate">{row.title}</TraceTitle>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <p className="whitespace-pre-wrap text-sm">{detail}</p>
          </TraceCollapsibleContent>
        </TraceCollapsible>
        <ActivityGovernance row={row} />
      </div>
    </div>
  );
}

export function QueueTrace({ queued }: { queued: NonNullable<ManagedAgentChatSession["queued"]> }) {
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

export function ChangeTree({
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

export function FileRow({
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

export function ChangeDiff({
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

export function groupChanges(changes: readonly ManagedAgentChatChange[]) {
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

export function fileName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

export function sessionLabel(session: ManagedAgentChatSession): string {
  const provider = session.providerLabel ?? session.codingAgent;
  const model = session.modelId;
  if (provider && model) return `${provider} · ${model}`;
  if (provider) return provider;
  return "Provider not recorded";
}

export function relativeThreadTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function turnCheckpointOptions(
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

export function statusLabel(status: ManagedAgentChatSession["status"]): string {
  if (status === "waiting_approval") return "Waiting on a person";
  if (status === "blocked") return "Blocked";
  if (status === "working") return "Working";
  if (status === "done") return "Done";
  return "Idle";
}

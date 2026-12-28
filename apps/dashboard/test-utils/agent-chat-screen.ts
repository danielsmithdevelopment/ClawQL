/**
 * Renders the real Agent Chat components for one thread, without a browser.
 * The page model is the one the components read. Anything a test does not set
 * is empty, and callbacks do nothing.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentChatComposer } from "@/components/managed/agent-chat/AgentChatComposer";
import { AgentChatDialogs } from "@/components/managed/agent-chat/AgentChatDialogs";
import { AgentChatMessageList } from "@/components/managed/agent-chat/AgentChatMessageList";
import {
  AgentChatPageModelProvider,
  type AgentChatPageModel,
} from "@/components/managed/agent-chat/model";
import { formatAgentChatHostBadge } from "@/lib/managed/agent-chat-host-view";
import type { ManagedAgentChatSession } from "@/lib/managed/client";

const LISTS = new Set([
  "sessions",
  "providers",
  "repoChoices",
  "guestLinks",
  "activity",
  "queued",
  "turnCheckpoints",
  "changes",
  "attachments",
  "diffComments",
  "modelChoices",
  "computers",
]);
const TEXTS = new Set([
  "providerId",
  "modelId",
  "boundModelId",
  "repoFullName",
  "repoRef",
  "draft",
  "guestTtlHours",
  "renameDraft",
  "sessionQuery",
  "providerName",
  "modelName",
  "runnerId",
  "projectId",
]);

export type AgentChatScreen = {
  readonly html: string;
  /** Visible text of the element with this test id, or null when it is not shown. */
  readonly text: (testId: string) => string | null;
  /** Its opening tag, for attributes such as `disabled`. */
  readonly tag: (testId: string) => string | null;
};

const VOID = /^(area|br|col|hr|img|input|link|meta|source|wbr)$/;

function elementHtml(html: string, testId: string): { open: string; inner: string } | null {
  const start = new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>`, "i").exec(html);
  if (!start) return null;
  const from = start.index + start[0].length;
  if (VOID.test(start[1] ?? "") || start[0].endsWith("/>")) return { open: start[0], inner: "" };
  const tags = new RegExp(`<(/?)${start[1]}(?=[\\s>/])[^>]*>`, "gi");
  tags.lastIndex = from;
  let depth = 1;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return { open: start[0], inner: html.slice(from, match.index) };
  }
  throw new Error(`unclosed element ${testId}`);
}

const visibleText = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

export function renderAgentChat(
  selected: ManagedAgentChatSession,
  overrides: Partial<AgentChatPageModel> = {}
): AgentChatScreen {
  const known: Partial<AgentChatPageModel> = {
    managedSession: { role: "Member" },
    sessions: [selected],
    selected,
    selectedId: selected.id,
    selectedHostBadge: formatAgentChatHostBadge(selected),
    activity: selected.activity ?? [],
    queued: selected.queued ?? [],
    anyProviderAvailable: true,
    ...overrides,
  };
  const model = new Proxy(known, {
    get(target, name: string) {
      if (name in target) return target[name as keyof AgentChatPageModel];
      if (/^(on|set)[A-Z]/.test(name)) return () => undefined;
      if (LISTS.has(name)) return [];
      if (TEXTS.has(name)) return "";
      return null;
    },
  }) as AgentChatPageModel;
  const html = renderToStaticMarkup(
    React.createElement(
      AgentChatPageModelProvider,
      { value: model },
      React.createElement(AgentChatMessageList),
      React.createElement(AgentChatDialogs),
      React.createElement(AgentChatComposer)
    )
  );
  return {
    html,
    text: (testId) => {
      const found = elementHtml(html, testId);
      return found ? visibleText(found.inner) : null;
    },
    tag: (testId) => elementHtml(html, testId)?.open ?? null,
  };
}

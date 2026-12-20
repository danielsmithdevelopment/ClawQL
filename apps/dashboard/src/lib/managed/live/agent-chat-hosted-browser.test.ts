import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { journalHostedBrowserCapture } from "./agent-chat-hosted-browser";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

describe("hosted browser capture journal", () => {
  it("records captured HTML on the session", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-browser-journal-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const session = createAgentChatSession({
      title: "Browser",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const journaled = await journalHostedBrowserCapture({
      orgId: "org_live",
      sessionId: session.id,
      env,
      capture: {
        url: "http://127.0.0.1:4173/",
        selector: "button#save",
        html: '<button id="save">Save</button>',
        css: "display: inline-block;",
        pngBase64: "aaa",
      },
    });
    expect(journaled.session.lastBrowserCapture?.html).toContain('id="save"');
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: "org_live", env })
    );
    expect(loaded?.lastBrowserCapture?.html).toContain("Save");
    expect(loaded?.activity.some((row) => row.title === "Hosted browser capture")).toBe(true);
  });
});

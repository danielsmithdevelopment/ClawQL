/**
 * Agent Chat through its route, against a fake cloud model that keeps every request it gets.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { Effect } from "effect";

import { hasLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import { wireJson, wireRequest, type WirePerson } from "@/test-utils/wire-org";

export type FakeCloudModel = {
  /** Point `CLAWQL_ANTHROPIC_BASE_URL` here. */
  readonly baseUrl: string;
  /** Request bodies that carried a chat, newest last. */
  readonly requests: string[];
  /** Replace to answer from the request. */
  answer: (body: string) => string;
  readonly close: () => Promise<void>;
};

export async function startFakeCloudModel(): Promise<FakeCloudModel> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
        return;
      }
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type: string, value: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
      event("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: model.answer(body) },
      });
      event("message_delta", { delta: { stop_reason: "end_turn" } });
      event("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const model: FakeCloudModel = {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    answer: () => "ok",
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  return model;
}

/** Put an Anthropic key in the org's vault, where the secrets import saves it. */
export async function saveModelKey(home: string, orgId: string): Promise<void> {
  const vault = join(home, "orgs", orgId, "vault");
  await mkdir(vault, { recursive: true });
  await writeFile(
    join(vault, "providers.json"),
    JSON.stringify({ anthropicApiKey: "sk-ant-wire-000000000000" })
  );
}

export type WireChatMessage = {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly sources?: readonly Record<string, unknown>[];
};
export type WireChatSession = {
  readonly id: string;
  readonly status: string;
  readonly error?: string | null;
  readonly messages: readonly WireChatMessage[];
};

/** Send one message and wait for the turn to finish. */
export async function askCloudModel(
  person: WirePerson,
  prompt: string,
  options: { readonly sessionId?: string; readonly attachedNotePaths?: readonly string[] } = {}
): Promise<{
  readonly status: number;
  readonly error?: string;
  readonly session?: WireChatSession;
}> {
  const { GET, POST } = await import("@/app/api/managed/agent-chat/route");
  const sent = await POST(
    wireJson(person, "/api/managed/agent-chat", {
      prompt,
      providerId: "anthropic",
      modelId: "fake-model",
      ...options,
    })
  );
  const body = (await sent.json()) as { error?: string; session?: WireChatSession };
  if (!sent.ok || !body.session) return { status: sent.status, error: body.error };
  // Wait on the saved thread, then read it once through the route. Reading the route while a turn
  // finishes can mark it as lost; #1991 fixes that and has its own test.
  const id = body.session.id;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const saved = await Effect.runPromise(
      getAgentChatSessionEffect({ id, orgId: person.orgId, env: process.env })
    );
    if (saved && saved.status !== "working" && !hasLiveTurn(id)) break;
    if (Date.now() > deadline) throw new Error(`turn did not finish: ${JSON.stringify(saved)}`);
    await new Promise((done) => setTimeout(done, 40));
  }
  const res = await GET(wireRequest(person, `/api/managed/agent-chat?sessionId=${id}`));
  return {
    status: sent.status,
    session: ((await res.json()) as { session: WireChatSession }).session,
  };
}

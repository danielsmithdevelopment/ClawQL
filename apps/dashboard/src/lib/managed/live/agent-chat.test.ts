import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { listOfficialCodingAgentsEffect, launchBlockReason } from "./agent-chat-inventory";
import { sendAgentChatTurnEffect } from "./agent-chat-turn";
import { listAgentChatSessionsEffect } from "./agent-session-journal";
import { decideAgentChatPermissionEffect } from "./agent-chat-turn";
import { listManagedReviewEffect } from "./review";
import { listManagedSessionsEffect } from "./sessions";
import { mutateAgentChatJournalEffect } from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-chat-"));
}

function liveEnv(home: string, pathEnv: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    PATH: pathEnv,
  };
}

describe("cloud agent chat journal", () => {
  it("refuses a send that does not name a provider and model", async () => {
    const home = await tempHome();
    const env = liveEnv(home, join(home, "empty-bin"));
    await mkdir(join(home, "empty-bin"), { recursive: true });

    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
    expect(agents.every((row) => !row.present)).toBe(true);
    expect(launchBlockReason(agents)).toMatch(/No official coding-agent CLI/);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Summarize the failing test",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        }),
      ),
    ).rejects.toThrow(/Choose who you are talking to/);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Summarize the failing test",
          providerId: "cursor",
          modelId: "Cursor default",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        }),
      ),
    ).rejects.toThrow(/not installed|cannot start/);

    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: "org_live", env }),
    );
    expect(listed).toEqual([]);
  });

  it("answers from a local model and labels the session", async () => {
    const home = await tempHome();
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: { role: "assistant", content: "pong from local model" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        }),
      );
      expect(session.status).toBe("idle");
      expect(session.providerLabel).toBe("Local model");
      expect(session.modelId).toBe("qwen2.5:0.5b");
      expect(session.messages.some((message) => message.role === "agent" && message.text === "pong from local model")).toBe(true);

      const rows = await Effect.runPromise(
        listManagedSessionsEffect({ orgId: "org_live", env }),
      );
      expect(rows.sessions[0]?.meta).toMatch(/Local model · qwen2.5:0.5b/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("lists a parked permission on Review and keeps orgs apart", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: () => ({
          sessions: [
            {
              id: "acs_parked",
              title: "Parked turn",
              status: "waiting_approval",
              permissionPolicy: "approval-required",
              codingAgent: "Cursor",
              providerId: "cursor",
              providerLabel: "Cursor",
              modelId: "Cursor default",
              reason: null,
              createdAt: "2026-12-17T08:00:00.000Z",
              updatedAt: "2026-12-17T08:01:00.000Z",
              messages: [],
              pendingPermission: {
                id: "perm_acs_parked_1",
                prompt: "Write src/app.ts",
                createdAt: "2026-12-17T08:01:00.000Z",
              },
            },
          ],
          result: true,
        }),
      }),
    );

    const review = await Effect.runPromise(
      listManagedReviewEffect({ orgId: "org_live", env }),
    );
    expect(review.source).toBe("live");
    expect(review.items.some((item) => item.id === "perm_acs_parked_1")).toBe(true);
    expect(review.items.find((item) => item.id === "perm_acs_parked_1")?.kind).toBe(
      "permission",
    );

    const other = await Effect.runPromise(
      listManagedReviewEffect({ orgId: "org_other", env }),
    );
    expect(other.items.some((item) => item.id === "perm_acs_parked_1")).toBe(false);

    const sessions = await Effect.runPromise(
      listManagedSessionsEffect({ orgId: "org_live", env }),
    );
    expect(sessions.sessions[0]?.status).toBe("Waiting on a person");

    const decided = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_acs_parked_1",
        decision: "reject-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      }),
    );
    expect(decided.pendingPermission).toBeNull();
    expect(decided.status).toBe("idle");
  });


  it("detects an executable named agent without reading credential files", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const agentPath = join(bin, "agent");
    await writeFile(agentPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(agentPath, 0o755);
    const env = liveEnv(home, bin);
    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
    const cursor = agents.find((row) => row.id === "cursor");
    expect(cursor?.present).toBe(true);
    expect(cursor?.resolvedPath).toBe(agentPath);
    expect(launchBlockReason(agents)).toBeNull();
  });
});

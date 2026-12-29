/**
 * The launch journey's reply check against real console threads. The journey's fake model
 * once ended its streams without a `finish_reason`. The console marked every reply
 * "Cut off", and the journey still counted those replies as finished.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { finishedReplyVerified } from "../../../../e2e-cloud/journey/lib/assertions.mjs";

const ORG = "org_journey_reply";
const FINISH_CHUNK = /data: [^\n]*"finish_reason"[^\n]*\n\n/g;

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    );
  });
}

describe("launch journey reply check", () => {
  let fake: ChildProcess;
  let oldFake: Server;
  let fakeUrl = "";
  let oldFakeUrl = "";
  let home = "";

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-journey-reply-"));
    const vault = join(home, "orgs", ORG, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(
      join(vault, "providers.json"),
      JSON.stringify({ openaiApiKey: "sk-journey-reply-check-0001" })
    );

    const reserve = createServer();
    fakeUrl = await listen(reserve);
    await new Promise((resolve) => reserve.close(resolve));
    fake = spawn(process.execPath, ["e2e-cloud/journey/fakes/model-provider.mjs"], {
      env: {
        ...process.env,
        CLAWQL_JOURNEY_MODEL_PORT: new URL(fakeUrl).port,
        CLAWQL_JOURNEY_FAKE_LOG_DIR: join(home, "fakes"),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((resolve) => fake.stdout!.once("data", resolve));

    // The same fake as it was: identical apart from the missing finish_reason chunk.
    oldFake = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const upstream = await fetch(`${fakeUrl}${req.url}`, {
        method: req.method,
        headers: { authorization: String(req.headers.authorization) },
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
      });
      res.end((await upstream.text()).replace(FINISH_CHUNK, ""));
    });
    oldFakeUrl = await listen(oldFake);
  });

  afterAll(async () => {
    fake.kill();
    await new Promise((resolve) => oldFake.close(resolve));
  });

  const ask = (baseUrl: string) =>
    Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "Say hello. Repeat reference refaaaabbbbcccc.",
        providerId: "openai",
        modelId: "journey-fake-model",
        orgId: ORG,
        actor: "dana@example.test",
        env: {
          ...process.env,
          CLAWQL_HOME: home,
          CLAWQL_MANAGED_MULTI_TENANT: "1",
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
          CLAWQL_OPENAI_BASE_URL: `${baseUrl}/v1`,
        },
      })
    );
  const expectText = ["Journey fake model answer.", "refaaaabbbbcccc"];

  it("accepts a reply from the fake model", async () => {
    const session = await ask(fakeUrl);
    expect(finishedReplyVerified({ session, expectText })).toMatchObject({ ok: true });
  });

  it("refuses the same reply from the old fake, which never sent a finish_reason", async () => {
    const session = await ask(oldFakeUrl);
    expect(session.status).toBe("idle");
    expect(JSON.stringify(session.messages)).toContain(expectText[0]);
    expect(finishedReplyVerified({ session, expectText })).toMatchObject({ ok: false });
  });
});

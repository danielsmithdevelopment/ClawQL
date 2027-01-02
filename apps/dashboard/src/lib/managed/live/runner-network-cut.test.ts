/**
 * T40 rows RUN-07 and ACT-08: the network between a paired computer and the
 * console really goes away for as long as the row says, then comes back.
 * Both cuts run at the same time, on two computers.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS } from "clawql-agents";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, it } from "vitest";

import { recordHostedTerminalClosedEffect } from "./agent-chat-terminal-store";

import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  descendantPids,
  pidAlive,
  sleep,
  startTestConsole,
  waitFor,
  type ConsolePerson,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";

const ORG = "org_network_cut";

describe("a network cut between the computer and the console", () => {
  let terminalSession = "";
  let cloud: TestConsole;
  let ana: ConsolePerson;
  let max: ConsolePerson;
  const computers: TestComputer[] = [];

  beforeAll(async () => {
    cloud = await startTestConsole({ orgIds: [ORG] });
    ana = await cloud.person({ orgId: ORG, name: "ana" });
    max = await cloud.person({ orgId: ORG, name: "max" });
  }, 60_000);

  afterAll(async () => {
    await Promise.all(computers.map((computer) => computer.close()));
    // One late terminal save must finish before close puts CLAWQL_HOME back.
    process.env.CLAWQL_TEST_DELAY_TERMINAL_SAVE_MS = "500";
    if (!terminalSession) throw new Error("the terminal test did not open a session");
    void Effect.runPromise(
      recordHostedTerminalClosedEffect({
        orgId: ORG,
        sessionId: terminalSession,
        reason: "late save during close",
        env: process.env,
      })
    );
    await cloud.close();
  });

  async function computer(): Promise<TestComputer> {
    const made = await createTestComputer(cloud.url);
    computers.push(made);
    made.installAgent("claude-agent-acp");
    return made;
  }

  async function startTurn(
    person: ConsolePerson,
    runnerId: string,
    projectId: string,
    prompt: string
  ): Promise<string> {
    const sent = await cloud.chat(person, {
      prompt,
      providerId: "claude",
      modelId: "Agent default",
      runnerId,
      projectId,
    });
    if (sent.status !== 200) throw new Error(sent.text);
    return sent.body.session.id as string;
  }

  it.concurrent(
    "finishes a turn after 60 seconds offline with nothing lost or repeated (RUN-07)",
    async ({ expect }) => {
      const laptop = await computer();
      const project = await laptop.addProject("shop");
      const { runnerId } = await connectComputer(cloud, ana, laptop, "run07");
      const acrossTheCut = await startTurn(
        ana,
        runnerId,
        project.id,
        agentPrompt("spans the cut", [
          { say: "before the cut, " },
          { wait: 6_000 },
          { write: "during.txt", content: "written while offline\n" },
          { say: "during the cut, " },
          { wait: 62_000 },
          { say: "after the cut." },
        ])
      );
      const insideTheCut = await startTurn(
        ana,
        runnerId,
        project.id,
        agentPrompt("ends during the cut", [
          { say: "started online, " },
          { wait: 9_000 },
          { say: "ended offline." },
        ])
      );
      await waitFor(
        "both agents to be running",
        () => laptop.agentLog().filter((row) => row.type === "prompt").length === 2
      );
      await sleep(1_000);

      laptop.cutNetwork();
      const cutAt = Date.now();
      const requestsBefore = cloud.requests.filter(
        (row) => row.path.startsWith("/api/runner/") && row.at > cutAt
      ).length;
      expect(requestsBefore).toBe(0);
      while (Date.now() - cutAt < 60_000) {
        // An open page keeps asking for the thread. That must not end the turn.
        const shown = await cloud.call(
          ana,
          "GET",
          `/api/managed/agent-chat?sessionId=${acrossTheCut}`
        );
        expect(shown.body.session.status).toBe("working");
        await sleep(2_000);
      }
      expect((await cloud.thread(ORG, insideTheCut)).status).toBe("working");
      expect(
        laptop.agentLog().filter((row) => row.type === "finished"),
        "one of the two turns ended while the computer was offline"
      ).toHaveLength(1);
      laptop.restoreNetwork();

      const expected = {
        [acrossTheCut]: "before the cut, during the cut, after the cut.",
        [insideTheCut]: "started online, ended offline.",
      };
      for (const [id, reply] of Object.entries(expected)) {
        const thread = await cloud.waitForThread(
          ORG,
          id,
          (current) => current.status === "idle",
          60_000
        );
        expect(thread.reason).toBeNull();
        expect(thread.messages.filter((row) => row.role === "operator")).toHaveLength(1);
        expect(
          thread.messages.filter((row) => row.role === "agent").map((row) => row.text)
        ).toEqual([reply]);
        expect(thread.messages.filter((row) => row.role === "system")).toEqual([]);
        const lastSeqs = JSON.parse(
          readFileSync(join(laptop.runnerHome, "runner", "thread-last-seq.json"), "utf8")
        ) as { sessions: Record<string, number> };
        expect(thread.runnerEventSeq).toBe(lastSeqs.sessions[id]);
      }
      const files = (await cloud.thread(ORG, acrossTheCut)).changes ?? [];
      expect(files.map((row) => row.path)).toEqual(["during.txt"]);
      expect(files[0]!.diff).toContain("written while offline");

      // The computer's own record: each prompt arrived once and each turn ended once.
      const log = laptop.agentLog();
      expect(log.filter((row) => row.type === "prompt")).toHaveLength(2);
      expect(log.filter((row) => row.type === "finished")).toHaveLength(2);
      expect(existsSync(join(laptop.runnerHome, "runner", "outbox-aside"))).toBe(false);
    },
    180_000
  );

  it.concurrent(
    "keeps the terminal's program running through 30 seconds offline and shows what was missed (ACT-08)",
    async ({ expect }) => {
      const laptop = await computer();
      const project = await laptop.addProject("shop");
      const { runnerId } = await connectComputer(cloud, max, laptop, "act08");
      const openTerminal = async (text: string) => {
        const id = await startTurn(
          max,
          runnerId,
          project.id,
          agentPrompt(text, [{ say: "ready" }])
        );
        await cloud.waitForThread(ORG, id, (thread) => thread.status === "idle");
        await cloud.chat(max, { action: "pty_decide", sessionId: id, decision: "allow-once" });
        const opened = await cloud.chat(max, { action: "pty_create", sessionId: id });
        expect(opened.status, opened.text).toBe(200);
        terminalSession = id;
        return { id, ptyId: opened.body.pty.ptyId as string };
      };
      const read = async (id: string, afterSeq = 0) => {
        const reply = await cloud.chat(max, { action: "pty_read", sessionId: id, afterSeq });
        expect(reply.status, reply.text).toBe(200);
        return reply.body.pty as {
          ptyId: string;
          alive: boolean;
          seq: number;
          chunks: { data: string }[];
        };
      };
      const text = (pty: { chunks: { data: string }[] }) =>
        pty.chunks.map((row) => row.data).join("");

      const counting = await openTerminal("count");
      const flooding = await openTerminal("flood");
      await cloud.chat(max, {
        action: "pty_input",
        sessionId: counting.id,
        data: 'n=0; while true; do n=$((n+1)); echo "tick-$n."; sleep 1; done\n',
      });
      // Four times the limit, printed while the computer is offline.
      const flood = RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS * 4;
      await cloud.chat(max, {
        action: "pty_input",
        sessionId: flooding.id,
        data: `sleep 8; head -c ${flood} /dev/zero | tr '\\0' x; echo; echo "flood"-ended; sleep 600\n`,
      });
      await waitFor("the first ticks", async () =>
        text(await read(counting.id)).includes("tick-2.")
      );
      const before = await read(counting.id);
      const shells = descendantPids(laptop.pid!);
      expect(shells.length).toBeGreaterThan(0);

      laptop.cutNetwork();
      const cutAt = Date.now();
      await sleep(30_000);
      expect(text(await read(counting.id))).not.toContain("tick-25.");
      laptop.restoreNetwork();

      const caughtUp = await waitFor(
        "the missed output",
        async () => {
          const pty = await read(counting.id, before.seq);
          return text(pty).includes("tick-32.") ? pty : null;
        },
        40_000
      );
      expect(Date.now() - cutAt).toBeGreaterThan(30_000);
      expect(caughtUp.ptyId).toBe(counting.ptyId);
      expect(caughtUp.alive).toBe(true);
      const ticks = [...text(await read(counting.id)).matchAll(/tick-(\d+)\./g)].map((row) =>
        Number(row[1])
      );
      expect(ticks).toEqual(ticks.map((_, index) => index + 1));
      const counted = ticks.length;
      await waitFor("the count to go on", async () =>
        text(await read(counting.id)).includes(`tick-${counted + 2}.`)
      );
      expect(shells.filter(pidAlive).length).toBeGreaterThan(0);

      const flooded = await waitFor(
        "the end of the flood",
        async () => {
          const pty = await read(flooding.id);
          return text(pty).includes("flood-ended") ? pty : null;
        },
        40_000
      );
      expect(flooded.alive).toBe(true);
      const shown = text(flooded).length;
      expect(shown).toBeGreaterThan(RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS / 2);
      expect(shown).toBeLessThanOrEqual(RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS);
    },
    180_000
  );
});

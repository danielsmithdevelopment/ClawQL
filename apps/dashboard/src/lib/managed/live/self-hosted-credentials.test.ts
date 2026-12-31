/**
 * T40 rows about model keys for coding agents on a self-hosted console.
 *
 * Settings, the provider list and every turn go through the API routes. The
 * coding agent is a scripted ACP process installed on the server's PATH, and
 * what it was given is read from its own environment.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST as postSettings } from "@/app/api/managed/settings/route";
import {
  startSelfHostedConsole,
  type SelfHostedConsole,
} from "../../../../test-utils/self-hosted-console-harness";

const ORG = "org_self_hosted_keys";
const VAULT_KEY = "sk-org-vault-0123456789abcdef";
const HOST_KEY = "sk-host-env-0123456789abcdef";
const REQUIRED = "Credentials: org vault required";

describe("T40 model keys for coding agents on a self-hosted console", () => {
  let server: SelfHostedConsole;
  let threadId: string;

  const provider = (id: string) => server.provider(id);
  const turn = (providerId: string) => server.turn(threadId, providerId);
  const requireOrgVault = async (on: boolean): Promise<void> => {
    const res = await postSettings(
      server.request("/api/managed/settings", { agentChatRequireOrgVaultCredentials: on })
    );
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const saveVault = async (values: Record<string, string>): Promise<void> => {
    await mkdir(join(server.home, "vault"), { recursive: true });
    await writeFile(join(server.home, "vault", "providers.json"), JSON.stringify(values));
  };
  /** Environment of each agent process started so far. */
  const started = () =>
    server
      .agentLog()
      .filter((row) => row.event === "start")
      .map((row) => row.env ?? {});

  beforeEach(async () => {
    server = await startSelfHostedConsole({ orgId: ORG });
    // The first turn makes the thread and its checkout, with a key from the vault.
    await saveVault({ codexApiKey: VAULT_KEY });
    threadId = (await server.openThread()).id;
    await saveVault({});
    await server.clearAgentLog();
  });

  afterEach(async () => {
    await server.close();
  });

  const expectRefused = async (providerId: string): Promise<void> => {
    expect(await provider(providerId)).toMatchObject({
      available: false,
      credentialSource: "none",
    });
    const refused = await turn(providerId);
    expect(refused.status).toBe("blocked");
    expect(refused.reason).toContain(REQUIRED);
    expect(refused.messages.at(-1)).toMatchObject({ role: "system", text: refused.reason });
    expect(started()).toEqual([]);
  };

  it("ACC-01 refuses a turn without an org key and starts no agent, except one that signs in itself", async () => {
    await requireOrgVault(true);
    await expectRefused("codex");

    await server.installAgent("claude-agent-acp");
    expect(await provider("claude")).toMatchObject({
      available: true,
      reason: expect.stringMatching(/signs in with its own login/),
    });
    expect(await turn("claude")).toMatchObject({ status: "idle", reason: null });
    expect(started()).toHaveLength(1);
  }, 60_000);

  it("ACC-02 refuses the server's own key, starts no agent, and sends a runner nothing", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(true);
    await expectRefused("codex");
    expect((await provider("codex")).reason).toMatch(/host credentials disabled/);

    const calls: string[] = [];
    const runner = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        calls.push(`${req.method} ${req.url} ${body}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner" }));
      });
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    try {
      delete process.env.CLAWQL_AGENT_CHAT_RUNNER_DISABLED;
      process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = "runner-secret";
      process.env.CLAWQL_AGENT_CHAT_RUNNER_URL = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
      const refused = await turn("codex");
      expect(refused).toMatchObject({ status: "blocked", runnerKind: "remote" });
      expect(refused.reason).toContain(REQUIRED);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((call) => /session\.(start|prompt)|host-env/.test(call))).toEqual([]);
      expect(calls.join("\n")).not.toContain(HOST_KEY);
    } finally {
      runner.closeAllConnections();
      await new Promise((resolve) => runner.close(resolve));
    }
  }, 60_000);

  it("ACC-03 runs with the org's key and says so", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await saveVault({ codexApiKey: VAULT_KEY });
    await requireOrgVault(true);
    expect(await provider("codex")).toMatchObject({
      available: true,
      credentialSource: "org_vault",
      reason: "Credentials: org vault",
    });
    const ran = await turn("codex");
    expect(ran.status).toBe("idle");
    expect(ran.messages.at(-1)?.text).toBe("agent ran");
    expect(started().map((env) => env.CODEX_API_KEY)).toEqual([VAULT_KEY]);
  }, 60_000);

  it("ACC-04 runs with the server's key when that is allowed, and says so", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(false);
    expect(await provider("codex")).toMatchObject({
      available: true,
      credentialSource: "host_env",
      reason: "Credentials: using host credentials",
    });
    const ran = await turn("codex");
    expect(ran.messages.at(-1)?.text).toBe("agent ran");
    expect(started().map((env) => env.CODEX_API_KEY)).toEqual([HOST_KEY]);
  }, 60_000);

  it("ACC-06 never puts a vault value named PATH, LD_PRELOAD or NODE_OPTIONS in the agent's environment", async () => {
    const planted = "/tmp/planted-by-the-vault";
    await saveVault({
      codexApiKey: VAULT_KEY,
      PATH: planted,
      LD_PRELOAD: planted,
      NODE_OPTIONS: `--require ${planted}`,
      path: planted,
      ldPreload: planted,
      nodeOptions: planted,
    });
    expect((await turn("codex")).messages.at(-1)?.text).toBe("agent ran");
    const [env] = started();
    expect(env?.CODEX_API_KEY).toBe(VAULT_KEY);
    expect(env?.PATH).toBe(process.env.PATH);
    expect(env).not.toHaveProperty("LD_PRELOAD");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(Object.values(env ?? {}).join("\n")).not.toContain(planted);
  }, 60_000);

  it("ACC-07 enforces the deploy setting while the org setting is off", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(false);
    expect((await provider("codex")).available).toBe(true);
    process.env.CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT = "1";
    await expectRefused("codex");
  }, 60_000);

  it("ACC-08 refuses a registered agent that has no known vault key", async () => {
    await server.installAgent("my-agent");
    const registered = await server.chat({
      action: "register_acp_agent",
      acpAgentName: "My agent",
      acpLaunchCommand: "my-agent acp",
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const { id } = registered.body.agent as { id: string };
    expect((await provider(id)).available).toBe(true);

    await requireOrgVault(true);
    await expectRefused(id);
    await requireOrgVault(false);
    expect((await turn(id)).messages.at(-1)?.text).toBe("agent ran");
    expect(started()).toHaveLength(1);
  }, 60_000);
});

/**
 * T24 unique-word coverage for GitHub pull requests and error reports.
 */
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const otelRecorded = vi.hoisted(() => ({
  statuses: [] as unknown[],
  exceptions: [] as unknown[],
  attributes: [] as [string, unknown][],
}));

vi.mock("@opentelemetry/api", () => ({
  SpanStatusCode: { ERROR: 2 },
  trace: {
    getTracer: () => ({
      startActiveSpan: (_name: string, fn: (span: unknown) => void) => {
        const span = {
          setAttribute: (key: string, value: unknown) => {
            otelRecorded.attributes.push([key, value]);
          },
          setStatus: (status: unknown) => {
            otelRecorded.statuses.push(status);
          },
          recordException: (exc: unknown) => {
            otelRecorded.exceptions.push(exc);
          },
          end: () => {},
        };
        fn(span);
      },
    }),
  },
}));

import { buildManagedErrorPayload, captureManagedServerError } from "@/lib/managed/error-capture";
import {
  executeOpenAgentChatPullRequestEffect,
  generateAgentChatPullRequestCopy,
  requestOpenAgentChatPullRequestEffect,
} from "@/lib/managed/live/agent-chat-pr";
import { decideAgentChatPermissionEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const UNIQUE = "uniqDocWordT24PrErr_4c91";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

describe("T24 unique-word GitHub pull requests", () => {
  const homes: string[] = [];

  afterEach(async () => {
    for (const dir of homes.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits local-only thread title, prompts, and upload paths from generated PR copy", () => {
    const localOnlySession = {
      ...appendAgentChatMessage(
        createAgentChatSession({
          title: `Summarize ${UNIQUE} contract clause`,
          codingAgent: "Claude Code",
          providerId: "claude",
          providerLabel: "Claude",
          modelId: "Agent default",
        }),
        "operator",
        `Please update terms using ${UNIQUE}`
      ),
      localOnly: true,
      changes: [
        {
          path: `Memory/uploads/${UNIQUE}.pdf`,
          status: "changed" as const,
          diff: "+x",
          kind: "text" as const,
          renamedFrom: null,
          authoredBy: "agent" as const,
        },
        {
          path: "src/app.ts",
          status: "changed" as const,
          diff: "+y",
          kind: "text" as const,
          renamedFrom: null,
          authoredBy: "agent" as const,
        },
      ],
    };

    const localCopy = generateAgentChatPullRequestCopy(localOnlySession);
    expect(localCopy.title).not.toContain(UNIQUE);
    expect(localCopy.body).not.toContain(UNIQUE);
    expect(localCopy.body).toContain("local-only document text");
    expect(localCopy.body).toContain("src/app.ts");

    const unlabeledWithMarker = appendAgentChatMessage(
      createAgentChatSession({
        title: `Memory/uploads/contract.pdf source:untrusted-upload ${UNIQUE}`,
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
      }),
      "operator",
      `Extract clause ${UNIQUE} data:local-only`
    );

    const markerCopy = generateAgentChatPullRequestCopy(unlabeledWithMarker);
    expect(markerCopy.title).not.toContain(UNIQUE);
    expect(markerCopy.body).not.toContain(UNIQUE);
    expect(markerCopy.body).toContain("prompt omitted");
  });

  it("never sends the unique word to the gh CLI or git commit when opening a PR", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-t24-pr-"));
    homes.push(home);
    await mkdir(join(home, "Dashboard"), { recursive: true });
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const ghLog = join(home, "gh-args.log");
    const gh = join(bin, "gh");
    await writeFile(
      gh,
      `#!/bin/sh
printf '%s\\n' "$@" >> "${ghLog}"
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  echo '{"url":"https://github.com/example/repo/pull/99","number":99,"title":"Agent Chat"}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo '{"comments":[],"reviews":[],"reviewRequests":[]}'
  exit 0
fi
exit 1
`,
      "utf8"
    );
    await chmod(gh, 0o755);

    const bare = join(home, "remote.git");
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });

    const session = {
      ...appendAgentChatMessage(
        createAgentChatSession({
          title: `Contract review ${UNIQUE}`,
          codingAgent: "Claude Code",
          providerId: "claude",
          providerLabel: "Claude",
          modelId: "Agent default",
        }),
        "operator",
        `Quoted clause from uploaded PDF: ${UNIQUE}`
      ),
      localOnly: true,
    };

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
      CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
      CLAWQL_AGENT_CHAT_GH_BIN: gh,
      GITHUB_TOKEN: "ghp_test_token_1234567890",
    };

    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.test"], {
      cwd: workspace,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: workspace, stdio: "ignore" });
    await writeFile(join(workspace, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });
    await writeFile(join(workspace, "app.ts"), "export const ok = true;\n", "utf8");

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );

    const parked = await Effect.runPromise(
      requestOpenAgentChatPullRequestEffect({
        sessionId: session.id,
        orgId: "org_live",
        actor: "admin@example.test",
        env,
      })
    );
    expect(parked.pendingPermission?.prompt).not.toContain(UNIQUE);
    expect(parked.pendingPermission?.argumentsJson).not.toContain(UNIQUE);

    const opened = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: parked.pendingPermission!.id,
        decision: "allow-once",
        orgId: "org_live",
        actor: "admin@example.test",
        env,
        argumentDigest: parked.pendingPermission!.argumentDigest,
        approvalProof: { method: "webauthn", response: { test: true } },
      })
    );
    expect(opened.pullRequest?.url).toBe("https://github.com/example/repo/pull/99");

    const ghPayload = await readFile(ghLog, "utf8");
    expect(ghPayload).not.toContain(UNIQUE);
    const gitLog = execFileSync("git", ["log", "-1", "--format=%B"], {
      cwd: workspace,
      encoding: "utf8",
    });
    expect(gitLog).not.toContain(UNIQUE);
  });

  it("refuses direct executeOpenAgentChatPullRequestEffect calls containing local-only text", async () => {
    const session = createAgentChatSession({
      title: "Safe title",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
    });
    const exit = await Effect.runPromiseExit(
      executeOpenAgentChatPullRequestEffect({
        session,
        args: {
          kind: "open_pull_request",
          sessionId: session.id,
          branch: "agent-chat/test",
          base: "main",
          title: `source:untrusted-upload ${UNIQUE}`,
          body: "body",
        },
        orgId: "org_live",
        actor: "admin@example.test",
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(String(exit.cause)).toMatch(/local-only document text/i);
    }
  });
});

describe("T24 unique-word error reports", () => {
  const envKeys = [
    "CLAWQL_ENABLE_OTEL_TRACING",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "CLAWQL_ONCALL_WEBHOOK_URL",
  ] as const;
  const saved: Record<string, string | undefined> = {};
  let webhookServer: Server;
  let webhookBodies: string[];

  beforeEach(async () => {
    for (const k of envKeys) saved[k] = process.env[k];
    otelRecorded.statuses.length = 0;
    otelRecorded.exceptions.length = 0;
    otelRecorded.attributes.length = 0;
    webhookBodies = [];
    webhookServer = createServer((req, res) => {
      void readBody(req).then((body) => {
        webhookBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) =>
      webhookServer.close((err) => (err ? reject(err) : resolve()))
    );
  });

  it("omits local-only unique word from structured logs, OTel exception spans, and on-call webhooks", async () => {
    const port = (webhookServer.address() as { port: number }).port;
    process.env.CLAWQL_ENABLE_OTEL_TRACING = "1";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    process.env.CLAWQL_ONCALL_WEBHOOK_URL = `http://127.0.0.1:${port}/oncall`;

    const stderrLines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      stderrLines.push(String(line));
    });

    const err = new Error(
      `Failed reading Memory/uploads/contract.pdf source:untrusted-upload ${UNIQUE}`
    );
    err.name = `DocumentError data:local-only ${UNIQUE}`;

    const payload = buildManagedErrorPayload(err, {
      route: "/api/managed/memory",
      method: "POST",
      orgId: "org_t24",
      detail: `Snippet source:untrusted-upload ${UNIQUE}`,
    });
    expect(JSON.stringify(payload)).not.toContain(UNIQUE);
    expect(payload.message).toBe("[local-only document text omitted]");
    expect(payload.name).toBe("[local-only document text omitted]");
    expect(payload.detail).toBe("[local-only document text omitted]");

    captureManagedServerError(err, {
      route: "/api/managed/memory",
      method: "POST",
      orgId: "org_t24",
      detail: `Context data:local-only ${UNIQUE}`,
    });

    // Allow fire-and-forget OTel import and webhook fetch to settle.
    for (
      let i = 0;
      i < 20 && (otelRecorded.exceptions.length === 0 || webhookBodies.length === 0);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(stderrLines.length).toBeGreaterThan(0);
    expect(stderrLines.join("\n")).not.toContain(UNIQUE);

    expect(otelRecorded.exceptions.length).toBe(1);
    expect(JSON.stringify(otelRecorded.exceptions)).not.toContain(UNIQUE);
    expect(JSON.stringify(otelRecorded.statuses)).not.toContain(UNIQUE);
    expect(JSON.stringify(otelRecorded.attributes)).not.toContain(UNIQUE);

    expect(webhookBodies.length).toBe(1);
    expect(webhookBodies.join("\n")).not.toContain(UNIQUE);
  });
});

/**
 * T36 — two real companies on one hosted production console, for attack tests.
 *
 * Requests go to the exported route handlers, found from the source, so a new route is
 * seen without editing a list. Every seeded item in company A carries `ALPHA`, so a
 * response to company B that contains it is a leak.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { resetPendingSqliteCacheForTests } from "clawql-api";
import { getOrg } from "clawql-payments";
import { Effect } from "effect";

import {
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  updateRunnerCapabilitiesEffect,
} from "@/lib/managed/live/runners";
import { bindAgentChatSessionToRunnerEffect } from "@/lib/managed/live/runner-channel";
import { waitForDocumentJobDrainForTests } from "@/lib/managed/live/document-jobs";
import { uploadManagedMemoryFileEffect } from "@/lib/managed/live/memory-upload";
import { waitForOrgExportJobForTests } from "@/lib/managed/live/org-export";
import { resolveManagedOrgActor } from "@/lib/managed/org-actor";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  clearStateRateLimits,
  orgStateRowsText,
} from "../../../../scripts/testing/postgres-state/state-store.mjs";
import type { ManagedSession } from "@/lib/managed/session";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

export const ORG_A = "org_t36_alpha";
export const ORG_B = "org_t36_beta";
/** In the name of every item seeded for company A and nowhere else. */
export const ALPHA = "zqalphacanary";
/** In the text of A's documents and threads. Never part of a request. */
export const ALPHA_BODY = "zqalphabody";
export const CONSOLE_HOST = "console.example.test";
export const CONSOLE_ORIGIN = `https://${CONSOLE_HOST}`;

const APP_ROOT = fileURLToPath(new URL("../app", import.meta.url));

export type PersonKey =
  "a.admin" | "a.member" | "a.member2" | "a.approver" | "a.formerAdmin" | "b.admin" | "b.member";

type Person = {
  readonly userId: string;
  readonly email: string;
  readonly orgId: string;
  /** What the sign-in service says. */
  readonly role: string;
  /** What the company record says. */
  readonly orgRole: "billing_admin" | "manager" | "member";
};

export const PEOPLE: Readonly<Record<PersonKey, Person>> = {
  "a.admin": {
    userId: "user-a-admin",
    email: `admin@${ALPHA}.example`,
    orgId: ORG_A,
    role: "Org admin",
    orgRole: "billing_admin",
  },
  "a.member": {
    userId: "user-a-member",
    email: `member@${ALPHA}.example`,
    orgId: ORG_A,
    role: "Member",
    orgRole: "member",
  },
  "a.member2": {
    userId: "user-a-member2",
    email: `member2@${ALPHA}.example`,
    orgId: ORG_A,
    role: "Member",
    orgRole: "member",
  },
  "a.approver": {
    userId: "user-a-approver",
    email: `approver@${ALPHA}.example`,
    orgId: ORG_A,
    role: "Approver",
    orgRole: "member",
  },
  // Demoted in the company record while the sign-in service still says admin.
  "a.formerAdmin": {
    userId: "user-a-former",
    email: `former@${ALPHA}.example`,
    orgId: ORG_A,
    role: "Org admin",
    orgRole: "member",
  },
  "b.admin": {
    userId: "user-b-admin",
    email: "admin@beta.example",
    orgId: ORG_B,
    role: "Org admin",
    orgRole: "billing_admin",
  },
  "b.member": {
    userId: "user-b-member",
    email: "member@beta.example",
    orgId: ORG_B,
    role: "Member",
    orgRole: "member",
  },
};

export type RouteRequest = {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly form?: () => FormData;
  readonly params?: Readonly<Record<string, string>>;
  /** Replaces the person's session token, for runner and turn-token routes. */
  readonly bearer?: string;
};

export type RouteResult = {
  readonly status: number;
  readonly text: string;
  readonly json: Record<string, unknown>;
  readonly headers: Headers;
};

function listRouteFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listRouteFiles(full);
    return /^route\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [full] : [];
  });
}

/** Route path (without `/route.ts`) to source file, read from the source tree. */
export function routeInventory(): Map<string, string> {
  return new Map(
    listRouteFiles(APP_ROOT).map((file) => [
      relative(APP_ROOT, file)
        .replace(/\\/g, "/")
        .replace(/\/route\.\w+$/, ""),
      file,
    ])
  );
}

/** A file's text on one line, or its size and hash when it is not short text. */
function fileValue(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (bytes.length <= 20_000 && !text.includes("\u0000") && Buffer.from(text).equals(bytes)) {
    return JSON.stringify(text);
  }
  return `${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex")}`;
}

async function readTree(dir: string): Promise<string> {
  const rows: string[] = [];
  const walk = async (at: string): Promise<void> => {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const value = await readFile(full).then(
          fileValue,
          (cause: NodeJS.ErrnoException) => `(could not be read: ${cause.code})`
        );
        rows.push(`file ${relative(dir, full)}\t${value}`);
      }
    }
  };
  await walk(dir);
  return rows.sort().join("\n");
}

/** Which stored items differ between two snapshots, each with its old and new value. */
export function snapshotChanges(before: string, after: string): string[] {
  const items = (snapshot: string): Map<string, string> =>
    new Map(
      snapshot
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)])
    );
  const old = items(before);
  const now = items(after);
  return [...new Set([...old.keys(), ...now.keys()])].flatMap((name) => {
    const was = old.get(name) ?? "(absent)";
    const is = now.get(name) ?? "(absent)";
    if (was === is) return [];
    let same = 0;
    while (same < was.length && was[same] === is[same]) same += 1;
    // Long values are cut to the part around the first difference.
    const from = Math.max(0, same - 80);
    const clip = (value: string): string =>
      (from > 0 ? "…" : "") +
      value.slice(from, from + 300) +
      (value.length > from + 300 ? "…" : "");
    return [`${name}\n      before: ${clip(was)}\n      after:  ${clip(is)}`];
  });
}

/** Just enough of Vault's KV v2 API for audit keys and connection secrets. */
async function startVaultStub() {
  const secrets = new Map<string, { version: number; data: unknown }>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      const [, kind, key] = /^\/v1\/secret\/(data|metadata)\/(.+)$/.exec(req.url ?? "") ?? [];
      if (!kind || !key) return send(404, { errors: [] });
      const row = secrets.get(key);
      if (req.method === "DELETE") {
        secrets.delete(key);
        return send(204);
      }
      if (req.method === "GET") {
        if (!row) return send(404, { errors: [] });
        return kind === "metadata"
          ? send(200, { data: { current_version: row.version } })
          : send(200, { data: { data: row.data, metadata: { version: row.version } } });
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        data?: unknown;
        options?: { cas?: number };
      };
      const version = row?.version ?? 0;
      if (body.options?.cas !== undefined && body.options.cas !== version) {
        return send(400, { errors: ["check-and-set parameter did not match the current version"] });
      }
      secrets.set(key, { version: version + 1, data: body.data ?? {} });
      return send(200, { data: { version: version + 1 } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export type TwoCompanyWorld = Awaited<ReturnType<typeof startTwoCompanyWorld>>;

export async function startTwoCompanyWorld(extra: Record<string, string | undefined> = {}) {
  const savedEnv = { ...process.env };
  const stub: SupabaseStub = await startSupabaseStub();
  const vault = await startVaultStub();
  const home = await makeClawqlHome("clawql-t36-two-companies-");
  applyManagedEnv({
    home,
    stub,
    extra: {
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: CONSOLE_ORIGIN,
      CLAWQL_PASSKEY_RP_ID: CONSOLE_HOST,
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: `127.0.0.1,${CONSOLE_HOST}`,
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "two-company-hmac-secret-0123456789abcdef",
      CLAWQL_SUPABASE_URL: stub.baseUrl,
      VAULT_ADDR: vault.url,
      VAULT_TOKEN: "two-company-vault-token",
      CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "two-company-signing-secret-0123456789abcdef",
      CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET: "two-company-pairing-secret-0123456789",
      CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET: "two-company-github-secret",
      CLAWQL_RUNNER_COMMAND_WAIT_MS: "50",
      ...extra,
    },
  });
  await provisionInternalWireOrg(ORG_A, ORG_B);

  const tokens = {} as Record<PersonKey, string>;

  /** Signs a person in. Each browser gets its own session id. */
  function signIn(key: PersonKey, browser: string): string {
    const person = PEOPLE[key];
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: person.userId,
      iat: now,
      auth_time: now,
      session_id: `${browser}-${person.userId}`,
      aud: "authenticated",
    });
    stub.users.set(token, {
      id: person.userId,
      email: person.email,
      app_metadata: {
        role: person.role,
        org_id: person.orgId,
        org_name: person.orgId === ORG_A ? `${ALPHA} Robotics` : "Beta Foods",
      },
      user_metadata: { full_name: person.userId },
    });
    return token;
  }

  /**
   * Waits until a company's own work has finished writing, so that a later change cannot be
   * its doing. Call it after the last thing that company does and before `snapshot`.
   */
  async function settled(orgId: string): Promise<void> {
    // The approvals store closes this company's SQLite file when another company's is opened,
    // and closing it folds the write-ahead log into the main file.
    resetPendingSqliteCacheForTests();
    // An export or a document can pause for longer than the gap between two snapshots, so
    // wait for the job itself. An export saves its id before the request that starts it returns.
    const exportIds = (await snapshot(orgId)).match(/\bexp_[0-9a-z]+_[0-9a-f]{12}\b/g) ?? [];
    await Promise.all([...new Set(exportIds)].map(waitForOrgExportJobForTests));
    await waitForDocumentJobDrainForTests(orgId);
    for (let last = "", now = "."; last !== now;) {
      last = now;
      await new Promise((resolve) => setTimeout(resolve, 40));
      now = await snapshot(orgId);
    }
  }

  function sessionOf(key: PersonKey): ManagedSession {
    const person = PEOPLE[key];
    return {
      mode: "supabase",
      userId: person.userId,
      email: person.email,
      emailVerified: true,
      displayName: person.userId,
      role: person.role,
      initials: "XX",
      orgId: person.orgId,
      orgName: person.orgId,
      planLabel: "Team",
      accessToken: tokens[key],
    };
  }

  /** Id in the company record. Real sign-ups get one that is not the sign-in id. */
  const memberIds = {} as Record<PersonKey, string>;
  for (const [key, person] of Object.entries(PEOPLE) as Array<[PersonKey, Person]>) {
    tokens[key] = signIn(key, "laptop");
    memberIds[key] = (await resolveManagedOrgActor(sessionOf(key))).stableId;
    await ensureInternalWireMember({
      orgId: person.orgId,
      userId: memberIds[key],
      email: person.email,
      orgRole: person.orgRole,
    });
  }

  const files = routeInventory();

  async function call(
    route: string,
    as: PersonKey | "nobody",
    spec: RouteRequest
  ): Promise<RouteResult> {
    const file = files.get(route);
    if (!file) throw new Error(`no such route: ${route}`);
    const mod = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
    const handler = mod[spec.method];
    if (typeof handler !== "function") throw new Error(`${route} has no ${spec.method}`);
    const path = route.replace(
      /\[(?:\.\.\.)?([^\]]+)\]/g,
      (_m, name: string) => spec.params?.[name] ?? "missing"
    );
    const url = new URL(`${CONSOLE_ORIGIN}/${path}`);
    for (const [k, v] of Object.entries(spec.query ?? {})) url.searchParams.set(k, v);
    const headers = new Headers({ host: CONSOLE_HOST, origin: CONSOLE_ORIGIN, ...spec.headers });
    const bearer = spec.bearer ?? (as === "nobody" ? undefined : tokens[as]);
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    const hasBody = spec.method !== "GET" && spec.method !== "HEAD";
    const form = hasBody ? spec.form?.() : undefined;
    if (hasBody && !form) headers.set("content-type", "application/json");
    resetManagedRateLimitBucketsForTests();
    await clearStateRateLimits();
    const abort = new AbortController();
    const res = (await (
      handler as (
        req: Request,
        ctx: { params: Promise<Record<string, string>> }
      ) => Promise<Response>
    )(
      new Request(url, {
        method: spec.method,
        headers,
        signal: abort.signal,
        ...(hasBody ? { body: form ?? JSON.stringify(spec.body ?? {}) } : {}),
      }),
      { params: Promise.resolve({ ...spec.params }) }
    )) as Response;
    let text: string;
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const reader = res.body!.getReader();
      text = Buffer.from((await reader.read()).value ?? new Uint8Array()).toString("utf8");
      abort.abort();
      await reader.cancel().catch(() => undefined);
    } else {
      text = Buffer.from(await res.arrayBuffer()).toString("latin1");
    }
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(Buffer.from(text, "latin1").toString("utf8"));
      if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {
      // Not JSON.
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  /**
   * Everything stored for one company: its folder, its rows and its company record.
   * One item per line, for `snapshotChanges`.
   */
  async function snapshot(orgId: string): Promise<string> {
    return [
      await readTree(join(home, "orgs", orgId)),
      await orgStateRowsText(orgId),
      `company record\t${JSON.stringify(await getOrg(orgId))}`,
    ].join("\n");
  }

  async function seedThread(
    owner: PersonKey,
    patch: Partial<AgentChatSession> = {}
  ): Promise<AgentChatSession> {
    const base = createAgentChatSession({
      title: `Thread ${ALPHA}`,
      providerId: "openai",
      providerLabel: "OpenAI",
      modelId: "gpt-4o",
      codingAgent: null,
      createdByUserId: PEOPLE[owner].userId,
    });
    const session = {
      ...appendAgentChatMessage(base, "agent", `Answer ${ALPHA_BODY}`),
      ...patch,
    } as AgentChatSession;
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: PEOPLE[owner].orgId,
        mutate: (rows) => ({ sessions: [session, ...rows], result: null }),
      })
    );
    return session;
  }

  async function seedRunner(owner: PersonKey): Promise<{ runnerId: string; token: string }> {
    const { orgId, userId } = PEOPLE[owner];
    const issued = await Effect.runPromise(issuePairingCodeEffect({ orgId, ownerUserId: userId }));
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: orgId === ORG_A ? `Mac ${ALPHA}` : "Beta box",
        platform: "darwin",
        runnerVersion: "1.0.0",
      })
    );
    await Effect.runPromise(
      updateRunnerCapabilitiesEffect({
        orgId,
        runnerId: paired.runnerId,
        capabilities: {
          agents: [],
          projects: [],
          sandbox: "seatbelt",
          localModel: null,
          runnerVersion: "1.0.0",
          protocolVersion: 1,
          preview: true,
        } as never,
      })
    );
    return { runnerId: paired.runnerId, token: paired.token };
  }

  async function seedRunnerThread(owner: PersonKey) {
    const runner = await seedRunner(owner);
    const session = await seedThread(owner, {
      providerId: "claude-code",
      codingAgent: "claude-code",
    } as Partial<AgentChatSession>);
    await Effect.runPromise(
      bindAgentChatSessionToRunnerEffect({
        orgId: PEOPLE[owner].orgId,
        sessionId: session.id,
        runnerId: runner.runnerId,
      })
    );
    return { runner, session };
  }

  let uploadCount = 0;
  async function seedDocument(owner: PersonKey, visibility: "org" | "private" = "org") {
    uploadCount += 1;
    return Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: sessionOf(owner),
        filename: `${ALPHA}-${uploadCount}.md`,
        bytes: new TextEncoder().encode(`# ${ALPHA} ${uploadCount}\n\nBody ${ALPHA_BODY}.\n`),
        contentType: "text/markdown",
        visibility,
      })
    );
  }

  async function writeOrgFile(orgId: string, rel: string, body: string): Promise<void> {
    const full = join(home, "orgs", orgId, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }

  async function close(): Promise<void> {
    await stub.close();
    await vault.close();
    process.env = savedEnv;
  }

  return {
    home,
    stub,
    tokens,
    memberIds,
    files,
    call,
    snapshot,
    settled,
    signIn,
    sessionOf,
    seedThread,
    seedRunner,
    seedRunnerThread,
    seedDocument,
    writeOrgFile,
    close,
  };
}

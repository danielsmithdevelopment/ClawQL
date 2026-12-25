import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIssuedApiKeyStore } from "clawql-auth";
import { ConfiguredInferenceGateway } from "../gateway.js";
import { createOpenAiAdapter } from "../plugin/adapters/openai.js";
import {
  HOSTED_V1_MISSING_ORG_ERROR,
  hostedV1MissingOrg,
  issuedKeyOrgFromHeaders,
  orgIdForHostedV1,
} from "./issued-key-org.js";
import { createInferenceHttpApp } from "./server.js";

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function httpJson(
  url: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> }
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...init?.headers };
    if (init?.body) headers["Content-Type"] = "application/json";
    const req = request(
      url,
      {
        method: init?.method ?? "GET",
        headers: Object.keys(headers).length ? headers : undefined,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: data ? (JSON.parse(data) as unknown) : null,
          });
        });
      }
    );
    req.on("error", reject);
    if (init?.body) req.write(init.body);
    req.end();
  });
}

describe("hosted /v1 org from the API key", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the key org and ignores a different env org", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-v1-org-"));
    const storePath = join(home, "orgs", "org-a", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-a", "Auth"), { recursive: true });
    const prevHome = process.env.CLAWQL_HOME;
    process.env.CLAWQL_HOME = home;
    const store = createIssuedApiKeyStore({ path: storePath });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-a",
        role: "operator",
        scope: ["execute"],
        orgId: "org-a",
      })
    );
    const prev = {
      home: process.env.CLAWQL_HOME,
      store: process.env.CLAWQL_AUTH_API_KEY_STORE_PATH,
      mt: process.env.CLAWQL_MANAGED_MULTI_TENANT,
      org: process.env.CLAWQL_MANAGED_ORG_ID,
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = storePath;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_ORG_ID = "org-b";
    try {
      const keyOrg = await issuedKeyOrgFromHeaders({
        authorization: `Bearer ${issued.secret}`,
        "x-clawql-org": "org-b",
      });
      expect(keyOrg?.orgId).toBe("org-a");
      expect(
        orgIdForHostedV1({
          keyOrgId: keyOrg?.orgId,
          contextOrgId: "org-b",
          env: process.env,
        })
      ).toBe("org-a");
      expect(
        orgIdForHostedV1({
          keyOrgId: null,
          contextOrgId: "org-b",
          env: process.env,
        })
      ).toBeUndefined();
      expect(hostedV1MissingOrg(undefined, process.env)).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prevHome;
      if (prev.store === undefined) delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
      else process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = prev.store;
      if (prev.mt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = prev.mt;
      if (prev.org === undefined) delete process.env.CLAWQL_MANAGED_ORG_ID;
      else process.env.CLAWQL_MANAGED_ORG_ID = prev.org;
    }
  });

  it("refuses hosted /v1 when the presented key has no org", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-v1-no-org-"));
    const storePath = join(home, "Auth", "api-keys.json");
    await mkdir(join(home, "Auth"), { recursive: true });
    const prev = {
      home: process.env.CLAWQL_HOME,
      store: process.env.CLAWQL_AUTH_API_KEY_STORE_PATH,
      mt: process.env.CLAWQL_MANAGED_MULTI_TENANT,
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = storePath;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const store = createIssuedApiKeyStore({ path: storePath });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-none",
        role: "operator",
        scope: ["execute"],
      })
    );
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_AUTH_API_KEY_STORE_PATH: storePath,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const keyOrg = await issuedKeyOrgFromHeaders({ authorization: `Bearer ${issued.secret}` }, env);
    expect(keyOrg).not.toBeNull();
    expect(keyOrg?.orgId).toBeUndefined();
    const orgId = orgIdForHostedV1({
      keyOrgId: keyOrg?.orgId,
      contextOrgId: "org-b",
      env,
    });
    expect(orgId).toBeUndefined();
    expect(hostedV1MissingOrg(orgId, env)).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          model: "gpt-4o",
          choices: [{ message: { content: "pong" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      }))
    );
    const gateway = new ConfiguredInferenceGateway(
      new Map([
        [
          "openai",
          createOpenAiAdapter({ apiKey: "test-key", baseUrl: "https://api.openai.com/v1" }),
        ],
      ])
    );
    const app = createInferenceHttpApp({ gateway, env, store: null });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected bound TCP port");
    }
    try {
      const refused = await httpJson(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "ping" }],
        }),
        headers: { Authorization: `Bearer ${issued.secret}` },
      });
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain(HOSTED_V1_MISSING_ORG_ERROR);
    } finally {
      await closeHttpServer(server);
      if (prev.home === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prev.home;
      if (prev.store === undefined) delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
      else process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = prev.store;
      if (prev.mt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = prev.mt;
    }
  });
});

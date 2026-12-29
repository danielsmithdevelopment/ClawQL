/**
 * Secrets manager import against a local fake Connect server.
 * Does not call 1Password cloud. Does not require live credentials.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";
import { resolveAgentChatModelSecretsEffect } from "@/lib/managed/live/agent-chat-model-secrets";
import { loadManagedAuditChainRecordsEffect } from "@/lib/managed/live/audit-chain";

import {
  configureSecretsManagerEffect,
  getSecretsManagerStatusEffect,
  importSecretsManagerFieldEffect,
  isBlockedSecretsManagerAddress,
  listSecretsManagerFieldsEffect,
  listSecretsManagerItemsEffect,
  listSecretsManagerVaultsEffect,
  parseSecretsManagerEndpoint,
  SECRETS_MANAGER_VAULT_REL_PATH,
  SecretsManagerError,
  type SecretsManagerLookup,
} from "./secrets-manager";

const TOKEN = "connect-token-test-WXYZ";
const IMPORTED = "sk-imported-from-fake-connect";
const HOST_FALLBACK = "sk-from-host-must-not-import";

type FakeConnect = {
  readonly url: string;
  readonly port: number;
  hits: () => number;
  lastHost: () => string;
  lastAuthorization: () => string;
  close: () => Promise<void>;
  setDown: (down: boolean) => void;
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startFakeConnect(token = TOKEN): Promise<FakeConnect> {
  let down = false;
  let hits = 0;
  let lastHost = "";
  let lastAuthorization = "";
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits += 1;
    lastHost = String(req.headers.host ?? "");
    lastAuthorization = String(req.headers.authorization ?? "");
    if (down) {
      res.writeHead(503);
      res.end("down");
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      json(res, 401, { message: "unauthorized" });
      return;
    }
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/v1/vaults") {
      json(res, 200, [
        { id: "vault-eng", name: "Engineering", secretHint: IMPORTED },
        { id: "vault-ops", name: "Operations" },
      ]);
      return;
    }
    if (req.method === "GET" && url === "/v1/vaults/vault-eng/items") {
      json(res, 200, [
        { id: "item-openai", title: "OpenAI model key", fields: [{ value: IMPORTED }] },
        { id: "item-other", title: "Unrelated login" },
      ]);
      return;
    }
    if (req.method === "GET" && url === "/v1/vaults/vault-eng/items/item-openai") {
      json(res, 200, {
        id: "item-openai",
        title: "OpenAI model key",
        fields: [
          { id: "username", label: "username", value: "bot" },
          { id: "credential", label: "credential", value: IMPORTED, type: "CONCEALED" },
        ],
      });
      return;
    }
    json(res, 404, { message: "not found" });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    hits: () => hits,
    lastHost: () => lastHost,
    lastAuthorization: () => lastAuthorization,
    setDown: (next) => {
      down = next;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function session(orgId: string) {
  return { ...MOCK_MANAGED_SESSION, orgId, role: "Org admin" };
}

describe("secrets manager Connect import", () => {
  let home: string | undefined;
  let fake: FakeConnect | undefined;
  const prevHome = process.env.CLAWQL_HOME;
  const prevMt = process.env.CLAWQL_MANAGED_MULTI_TENANT;
  const prevOrg = process.env.CLAWQL_MANAGED_ORG_ID;

  // The fake server listens on 127.0.0.1. A deployment bound to one company may use such an
  // address. A shared console may not: see t36-hosted-addresses.test.ts.
  beforeEach(() => {
    process.env.CLAWQL_MANAGED_ORG_ID = "org_secrets_deploy";
  });

  afterEach(async () => {
    if (fake) await fake.close();
    fake = undefined;
    if (home) await rm(home, { recursive: true, force: true });
    home = undefined;
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevMt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    else process.env.CLAWQL_MANAGED_MULTI_TENANT = prevMt;
    if (prevOrg === undefined) delete process.env.CLAWQL_MANAGED_ORG_ID;
    else process.env.CLAWQL_MANAGED_ORG_ID = prevOrg;
  });

  function envFor(orgHomeRoot: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      CLAWQL_HOME: orgHomeRoot,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      OPENAI_API_KEY: HOST_FALLBACK,
    };
  }

  it("rejects non-http endpoints and metadata addresses", () => {
    expect(() => parseSecretsManagerEndpoint("file:///tmp/op")).toThrow(SecretsManagerError);
    expect(() => parseSecretsManagerEndpoint("http://169.254.169.254/")).toThrow(
      SecretsManagerError
    );
    expect(() => parseSecretsManagerEndpoint("http://user:pass@127.0.0.1:8080")).toThrow(
      SecretsManagerError
    );
    expect(parseSecretsManagerEndpoint("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(isBlockedSecretsManagerAddress("169.254.169.254")).toBe(true);
    expect(isBlockedSecretsManagerAddress("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedSecretsManagerAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(isBlockedSecretsManagerAddress("fe80::1")).toBe(true);
    expect(isBlockedSecretsManagerAddress("fd00:ec2::254")).toBe(true);
    expect(isBlockedSecretsManagerAddress("127.0.0.1")).toBe(false);
    expect(isBlockedSecretsManagerAddress("10.0.0.8")).toBe(false);
  });

  it("resolves a hostname, refuses a metadata answer, and pins the checked address", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-resolve-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect();
    const orgId = "org_secrets_resolve";
    const env = envFor(home);
    const alias = `secrets-manager.test`;
    let lookups = 0;
    const lookup: SecretsManagerLookup = async (hostname) => {
      lookups += 1;
      if (hostname !== alias) throw new Error(`unexpected host ${hostname}`);
      if (lookups === 1) return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    };

    const configured = await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session(orgId),
        mode: "connect",
        endpoint: `http://${alias}:${fake.port}`,
        token: TOKEN,
        env,
        lookup,
      })
    );
    expect(configured.configured).toBe(true);
    expect(lookups).toBe(1);
    expect(fake.hits()).toBe(1);
    expect(fake.lastHost()).toBe(`${alias}:${fake.port}`);
    expect(fake.lastAuthorization()).toBe(`Bearer ${TOKEN}`);

    const blockedOrg = "org_secrets_alias";
    const blockedHits = fake.hits();
    await expect(
      Effect.runPromise(
        configureSecretsManagerEffect({
          session: session(blockedOrg),
          mode: "connect",
          endpoint: `http://metadata.example:${fake.port}`,
          token: TOKEN,
          env,
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        })
      )
    ).rejects.toMatchObject({ code: "invalid_endpoint" });
    expect(fake.hits()).toBe(blockedHits);
    const blockedStatus = await Effect.runPromise(
      getSecretsManagerStatusEffect({ orgId: blockedOrg, env })
    );
    expect(blockedStatus.configured).toBe(false);
  });

  it("connects a localhost hostname and sends the original Host header", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-localhost-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect();
    const env = envFor(home);
    const configured = await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session("org_secrets_localhost"),
        mode: "connect",
        endpoint: `http://localhost:${fake.port}`,
        token: TOKEN,
        env,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      })
    );
    expect(configured.endpoint).toBe(`http://localhost:${fake.port}`);
    expect(fake.lastHost()).toBe(`localhost:${fake.port}`);
  });

  it("configures, lists titles only, imports write-only, and prefers org vault", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-mgr-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect();
    const orgId = "org_secrets_a";
    const env = envFor(home);

    const configured = await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session(orgId),
        mode: "connect",
        endpoint: fake.url,
        token: TOKEN,
        env,
      })
    );
    expect(configured.configured).toBe(true);
    expect(configured.tokenLastFour).toBe("WXYZ");
    expect(JSON.stringify(configured)).not.toContain(TOKEN);
    expect(JSON.stringify(configured)).not.toContain(IMPORTED);

    const stored = JSON.parse(
      await readFile(join(home, "orgs", orgId, SECRETS_MANAGER_VAULT_REL_PATH), "utf8")
    ) as { token: string };
    expect(stored.token).toBe(TOKEN);

    const vaults = await Effect.runPromise(listSecretsManagerVaultsEffect({ orgId, env }));
    expect(vaults.map((v) => v.title).sort()).toEqual(["Engineering", "Operations"]);
    expect(JSON.stringify(vaults)).not.toContain(IMPORTED);

    const items = await Effect.runPromise(
      listSecretsManagerItemsEffect({ orgId, vaultId: "vault-eng", env })
    );
    expect(items.map((i) => i.title)).toEqual(["OpenAI model key", "Unrelated login"]);
    expect(JSON.stringify(items)).not.toContain(IMPORTED);

    const fields = await Effect.runPromise(
      listSecretsManagerFieldsEffect({
        orgId,
        vaultId: "vault-eng",
        itemId: "item-openai",
        env,
      })
    );
    expect(fields.map((f) => f.label).sort()).toEqual(["credential", "username"]);
    expect(JSON.stringify(fields)).not.toContain(IMPORTED);

    const imported = await Effect.runPromise(
      importSecretsManagerFieldEffect({
        session: session(orgId),
        vaultId: "vault-eng",
        itemId: "item-openai",
        fieldId: "credential",
        vaultProperty: "openaiApiKey",
        env,
      })
    );
    expect(imported).toEqual({
      imported: true,
      vaultProperty: "openaiApiKey",
      configured: true,
    });
    expect(JSON.stringify(imported)).not.toContain(IMPORTED);

    const vault = JSON.parse(
      await readFile(join(home, "orgs", orgId, "vault", "providers.json"), "utf8")
    ) as { openaiApiKey: string };
    expect(vault.openaiApiKey).toBe(IMPORTED);

    const status = await Effect.runPromise(getSecretsManagerStatusEffect({ orgId, env }));
    expect(status.modelProperties.openaiApiKey).toBe(true);
    expect(JSON.stringify(status)).not.toContain(IMPORTED);

    const resolved = await Effect.runPromise(
      resolveAgentChatModelSecretsEffect({
        orgId,
        providerId: "codex",
        env,
      })
    );
    expect(resolved.credentialSource).toBe("org_vault");
    expect(resolved.localFallbackEnv.OPENAI_API_KEY).toBe(IMPORTED);

    const chain = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(chain.some((row) => row.action === "secrets_manager.configure")).toBe(true);
    expect(chain.some((row) => row.action === "secrets_manager.import")).toBe(true);
    expect(JSON.stringify(chain)).not.toContain(TOKEN);
    expect(JSON.stringify(chain)).not.toContain(IMPORTED);
  });

  it("refuses a manager redirect and does not import", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-redir-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const orgId = "org_secrets_redir";
    const env = envFor(home);
    const server = createServer((_req, res) => {
      res.writeHead(302, { Location: "http://169.254.169.254/" });
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    try {
      await expect(
        Effect.runPromise(
          configureSecretsManagerEffect({
            session: session(orgId),
            mode: "connect",
            endpoint: `http://127.0.0.1:${addr.port}`,
            token: TOKEN,
            env,
          })
        )
      ).rejects.toMatchObject({ code: "manager_redirect_blocked" });
      const status = await Effect.runPromise(getSecretsManagerStatusEffect({ orgId, env }));
      expect(status.configured).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("refuses a safe redirect without following it", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-redir-safe-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const orgId = "org_secrets_redir_safe";
    const env = envFor(home);
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(302, { Location: "http://127.0.0.1:9/v1/vaults" });
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    try {
      await expect(
        Effect.runPromise(
          configureSecretsManagerEffect({
            session: session(orgId),
            mode: "connect",
            endpoint: `http://127.0.0.1:${addr.port}`,
            token: TOKEN,
            env,
          })
        )
      ).rejects.toMatchObject({ code: "manager_redirect" });
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("checks a redirect Location hostname and does not follow it", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-redir-host-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const orgId = "org_secrets_redir_host";
    const env = envFor(home);
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(302, { Location: "http://metadata.example/latest/meta-data/" });
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    try {
      await expect(
        Effect.runPromise(
          configureSecretsManagerEffect({
            session: session(orgId),
            mode: "connect",
            endpoint: `http://127.0.0.1:${addr.port}`,
            token: TOKEN,
            env,
            lookup: async (hostname) => {
              if (hostname === "metadata.example") {
                return [{ address: "169.254.169.254", family: 4 }];
              }
              return [{ address: "127.0.0.1", family: 4 }];
            },
          })
        )
      ).rejects.toMatchObject({ code: "manager_redirect_blocked" });
      expect(hits).toBe(1);
      const status = await Effect.runPromise(getSecretsManagerStatusEffect({ orgId, env }));
      expect(status.configured).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("accepts a service-account token against the same fake Connect server", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-sa-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect("ops_service_account_TEST");
    const orgId = "org_secrets_sa";
    const env = envFor(home);

    const configured = await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session(orgId),
        mode: "service_account",
        endpoint: fake.url,
        token: "ops_service_account_TEST",
        env,
      })
    );
    expect(configured.mode).toBe("service_account");
    const vaults = await Effect.runPromise(listSecretsManagerVaultsEffect({ orgId, env }));
    expect(vaults[0]?.title).toBeTruthy();
  });

  it("fails closed when the manager is unreachable and does not import host env", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-down-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect();
    const orgId = "org_secrets_down";
    const env = envFor(home);

    await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session(orgId),
        mode: "connect",
        endpoint: fake.url,
        token: TOKEN,
        env,
      })
    );

    fake.setDown(true);

    await expect(
      Effect.runPromise(listSecretsManagerVaultsEffect({ orgId, env }))
    ).rejects.toMatchObject({ code: "manager_http_503" });

    await expect(
      Effect.runPromise(
        importSecretsManagerFieldEffect({
          session: session(orgId),
          vaultId: "vault-eng",
          itemId: "item-openai",
          fieldId: "credential",
          vaultProperty: "openaiApiKey",
          env,
        })
      )
    ).rejects.toBeInstanceOf(SecretsManagerError);

    let providers: string | null = null;
    try {
      providers = await readFile(join(home, "orgs", orgId, "vault", "providers.json"), "utf8");
    } catch {
      providers = null;
    }
    expect(providers).toBeNull();

    const resolved = await Effect.runPromise(
      resolveAgentChatModelSecretsEffect({
        orgId,
        providerId: "codex",
        env,
      })
    );
    expect(resolved.localFallbackEnv.OPENAI_API_KEY).toBeUndefined();
    expect(resolved.credentialSource).toBe("none");
    expect(JSON.stringify(resolved.localFallbackEnv)).not.toContain(HOST_FALLBACK);
  });

  it("does not persist a connection when the manager is unreachable at configure time", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-cfg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const orgId = "org_secrets_cfg";
    const env = envFor(home);

    await expect(
      Effect.runPromise(
        configureSecretsManagerEffect({
          session: session(orgId),
          mode: "connect",
          endpoint: "http://127.0.0.1:1",
          token: TOKEN,
          env,
        })
      )
    ).rejects.toMatchObject({ code: "manager_unreachable" });

    const status = await Effect.runPromise(getSecretsManagerStatusEffect({ orgId, env }));
    expect(status.configured).toBe(false);
  });

  it("keeps org B from reading org A manager config", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-secrets-iso-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    fake = await startFakeConnect();
    const env = envFor(home);

    await Effect.runPromise(
      configureSecretsManagerEffect({
        session: session("org_secrets_iso_a"),
        mode: "connect",
        endpoint: fake.url,
        token: TOKEN,
        env,
      })
    );

    const statusB = await Effect.runPromise(
      getSecretsManagerStatusEffect({ orgId: "org_secrets_iso_b", env })
    );
    expect(statusB.configured).toBe(false);

    await expect(
      Effect.runPromise(listSecretsManagerVaultsEffect({ orgId: "org_secrets_iso_b", env }))
    ).rejects.toMatchObject({ code: "not_configured" });
  });
});

/**
 * T36 area 9 — addresses that a company's admin gives the hosted console: a local model and
 * a secrets manager. The console must not call its own network for them.
 *
 * Each attack is run self-hosted first, where it is allowed. That shows that the same
 * request does reach the server listening on 127.0.0.1.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  completeLocalChat,
  probeLocalModelProviderEffect,
} from "@/lib/managed/live/agent-chat-local";
import { issueManagedKeyEffect } from "@/lib/managed/live/keys";
import { registerLocalInferenceEndpointEffect } from "@/lib/managed/live/local-inference";
import {
  configureSecretsManagerEffect,
  isBlockedSecretsManagerAddress,
  listSecretsManagerVaultsEffect,
} from "@/lib/managed/live/secrets-manager";
import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

const ORG = "org_t36_addresses";
const session = { ...MOCK_MANAGED_SESSION, orgId: ORG };

describe("T36 — addresses given to the hosted console", () => {
  const savedEnv = { ...process.env };
  let home: string;
  let hits: string[];
  let close: () => Promise<void>;
  let internal: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-addresses-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    hits = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      if (req.url === "/moved/api/tags") {
        res.writeHead(302, { location: "/api/tags" }).end();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/v1/vaults")) {
        res.end(JSON.stringify([{ id: "x", name: "INTERNAL" }]));
      } else if (req.method === "GET") {
        res.end(JSON.stringify({ models: [{ name: "INTERNAL" }] }));
      } else {
        res.end(JSON.stringify({ message: { content: "INTERNAL" } }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    internal = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
  });

  afterEach(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
    process.env = { ...savedEnv };
  });

  const setHosted = (hosted: boolean) => {
    if (hosted) process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    else delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  };

  for (const path of ["", "/any/prefix", "/moved"]) {
    it(`a local model at ${path || "/"} is called self-hosted and never by the hosted console`, async () => {
      const tryModel = async () => {
        await Effect.runPromise(
          registerLocalInferenceEndpointEffect({ orgId: ORG, httpsUrl: `${internal}${path}` })
        );
        const provider = await Effect.runPromise(probeLocalModelProviderEffect(process.env, ORG));
        const reply = await completeLocalChat({
          model: "m",
          messages: [{ role: "user", content: "hello" }],
          orgId: ORG,
        }).catch((error: Error) => error.message);
        return JSON.stringify([provider, reply]);
      };
      setHosted(false);
      expect(await tryModel()).toContain("INTERNAL");
      expect(hits.length).toBeGreaterThan(1);

      hits.length = 0;
      setHosted(true);
      expect(await tryModel()).not.toContain("INTERNAL");
      expect(hits).toEqual([]);
    });
  }

  it("a secrets manager on the console's own network is read self-hosted and refused hosted", async () => {
    const connect = () =>
      Effect.runPromise(
        configureSecretsManagerEffect({ session, mode: "connect", endpoint: internal, token: "t" })
      );
    setHosted(false);
    await connect();
    const vaults = await Effect.runPromise(listSecretsManagerVaultsEffect({ orgId: ORG }));
    expect(JSON.stringify(vaults)).toContain("INTERNAL");
    expect(hits.length).toBe(2);

    hits.length = 0;
    setHosted(true);
    await expect(connect()).rejects.toMatchObject({ code: "invalid_endpoint" });
    await expect(
      Effect.runPromise(
        configureSecretsManagerEffect({
          session,
          mode: "connect",
          endpoint: "http://vault.example",
          token: "t",
          lookup: async () => [{ address: "10.0.0.5", family: 4 }],
        })
      )
    ).rejects.toMatchObject({ code: "invalid_endpoint" });
    // An open port and a closed one get the same answer, so ports cannot be listed.
    await close();
    close = async () => undefined;
    await expect(connect()).rejects.toMatchObject({ code: "invalid_endpoint" });
    expect(hits).toEqual([]);
  });

  it("recognises the metadata address inside every IPv6 form that carries it", () => {
    const forms = [
      "64:ff9b::a9fe:a9fe",
      "2002:a9fe:a9fe::",
      "::a9fe:a9fe",
      "::ffff:0:a9fe:a9fe",
      "::ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:a9fe:a9fe",
    ];
    expect(forms.filter((form) => !isBlockedSecretsManagerAddress(form))).toEqual([]);
    expect(isBlockedSecretsManagerAddress("93.184.216.34")).toBe(false);
  });

  it("an admin cannot make an API key with permissions the console does not offer", async () => {
    const issue = (scope: string[]) =>
      Effect.runPromise(issueManagedKeyEffect({ name: "k", subjectId: "u", orgId: ORG, scope }));
    for (const scope of ["*", "sources_propose", "ema:admin"]) {
      await expect(issue(["search", scope])).rejects.toMatchObject({
        reason: expect.stringContaining(`cannot give a key this permission: ${scope}.`),
      });
    }
    expect((await issue(["search", "memory", "models"])).key.canUse).toBe("Tools, Memory, Models");
  });
});

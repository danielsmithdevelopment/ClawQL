/**
 * The `/credits` pages in a real browser, on the real gateway with its default headers.
 * A test that only reads the HTML does not notice that the browser refuses to use it.
 *
 * Mock balances only. CI must have Chrome. Elsewhere the test is skipped without it.
 */
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resetSpecCache } from "clawql-api";
import {
  appendCreditEntry,
  claimDirectory,
  creditsDirectoryLiveLayer,
  CreditsRequestsService,
  creditsRequestsLiveLayer,
  getCreditAccount,
} from "clawql-payments";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { createMcpHttpApp } from "../server-http.js";
import { CHROME, openChrome, type ChromePage } from "../test-utils/chrome.js";

const SPEC = join(
  dirname(fileURLToPath(import.meta.url)),
  "../test-utils/fixtures/minimal-petstore.json"
);
const ENV: Record<string, string | undefined> = {
  CLAWQL_AUTH_MODE: undefined,
  CLAWQL_API_KEY: undefined,
  CLAWQL_CREDITS_ENABLED: "1",
  CLAWQL_CREDITS_P2P_ENABLED: "1",
  CLAWQL_CREDITS_HATEOAS_BASE: undefined,
  CLAWQL_CREDITS_TRANSFER_REQUIRE_TOTP: undefined,
  CLAWQL_HOME: undefined,
  CLAWQL_HOSTED_BILLING: undefined,
  CLAWQL_HTTP_SKIP_GRAPHQL: "1",
  CLAWQL_HTTP_SKIP_PAYMENTS: undefined,
  CLAWQL_MANAGED_HOSTING: undefined,
  CLAWQL_MANAGED_MULTI_TENANT: undefined,
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  CLAWQL_SECURITY_HEADERS: undefined,
  CLAWQL_SPEC_PATH: SPEC,
  CLAWQL_SYNC_AUTO: "0",
  CLAWQL_SYNC_AUTO_PULL_ON_START: "0",
  STRIPE_SECRET_KEY: undefined,
};

const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
};
const stop = async (server: Server) => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};

describe.skipIf(!CHROME && !process.env.CI)("credits pages in Chrome", { timeout: 60_000 }, () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let base: string;
  let evil: string;
  let servers: Server[];
  let page: ChromePage;
  let closeChrome: () => Promise<void>;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(ENV)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    home = await mkdtemp(join(tmpdir(), "credits-pages-"));
    process.env.CLAWQL_HOME = home;
    resetSpecCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    for (const [tenantId, handle] of [
      ["alice", "alice"],
      ["bob", "bobby"],
    ] as const) {
      await claimDirectory({ tenantId, email: `${tenantId}@acme.test`, handle });
    }
    for (const tenantId of ["alice", "bob", "carol"]) {
      await appendCreditEntry(
        { tenantId, deltaCents: 10_000, kind: "topup_settled", grantSource: "topup" },
        process.env
      );
    }
    const gateway = createServer(
      await createMcpHttpApp({
        host: "127.0.0.1",
        skipSpecPreload: true,
        skipGraphqlAttach: true,
        skipMcpOAuth: true,
      })
    );
    // "localhost" is another website than "127.0.0.1" for a browser.
    const other = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<!doctype html><title>Other website</title>");
    });
    servers = [gateway, other];
    base = `http://127.0.0.1:${await listen(gateway)}`;
    evil = `http://localhost:${await listen(other)}/`;
    process.env.CLAWQL_CREDITS_HATEOAS_BASE = base;
    ({ page, close: closeChrome } = await openChrome());
  }, 90_000);

  afterAll(async () => {
    await closeChrome?.();
    await Promise.all((servers ?? []).map(stop));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    await rm(home, { recursive: true, force: true });
  });

  const balance = async (tenantId: string) =>
    (await getCreditAccount(tenantId, process.env)).balanceCents;
  const fill = async (name: string, value: string) => {
    const field = `document.querySelector('[name="${name}"]')`;
    await page.until(field);
    await page.run(`${field}.value = ${JSON.stringify(value)}`);
  };
  const press = async (text: string) => {
    const button = `[...document.querySelectorAll("button, a")].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;
    await page.until(button);
    await page.run(`${button}.click()`);
  };
  const see = (text: string) =>
    page.until(`document.body.innerText.includes(${JSON.stringify(text)})`);
  /** Alice asks for $12. The page only prints the CLI command for this. */
  const ask = async (to: string) => {
    const requests = Layer.provide(creditsRequestsLiveLayer(), creditsDirectoryLiveLayer());
    const { request } = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* CreditsRequestsService;
        return yield* service.create({ requesterTenantId: "alice", to, amountCents: 1_200 });
      }).pipe(Effect.provide(requests))
    );
    return { id: request.requestId, invite: request.inviteUrl };
  };

  it("shows the balance, with its styles", async () => {
    await page.open(`${base}/credits?tenant=alice`);
    await see("$100.00");
    expect(await page.run(`document.querySelector(".verb svg").clientWidth`)).toBeLessThan(40);
    await page.run(`document.querySelector("#toggle-bal").click()`);
    await page.until(`document.querySelector("#bal-amount.is-hidden")`);
    await press("Activity");
    await page.until(`location.pathname === "/credits/activity"`);
    expect(page.errors).toEqual([]);
  });

  it("sends money once, also after a double click, a refresh and Back", async () => {
    await page.open(`${base}/credits/pay?tenant=alice`);
    await fill("to", "@bobby");
    await fill("amount", "10");
    await press("Continue");
    await see("to @bobby");
    await page.until(`document.querySelector("img").naturalWidth > 0`);
    await fill("from", "alice");
    await press("Stage payment");
    await see("review before money moves");
    expect(await balance("alice")).toBe(10_000);

    await page.run(`(() => {
      const form = document.querySelector('form[action="/credits/transfer/confirm"]');
      form.requestSubmit();
      form.requestSubmit();
    })()`);
    await see("Transfer authorized");
    await page.run("location.reload()");
    await see("Transfer authorized");
    // Back goes to the page that had the form. It must not offer to pay again.
    await page.run("history.back()");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await see("Transfer authorized");
    expect(await page.run(`document.querySelectorAll('[action$="/confirm"]').length`)).toBe(0);
    expect([await balance("alice"), await balance("bob")]).toEqual([9_000, 11_000]);
    expect(page.errors).toEqual([]);
  });

  it("builds the command for a request", async () => {
    await page.open(`${base}/credits/request/new?tenant=alice`);
    await fill("to", "o'neil $(id)@acme.test");
    await fill("amount", "12");
    await press("Copy CLI");
    await see(`--to 'o'\\''neil $(id)@acme.test' --amount '12'`);
  });

  it("accepts an invite and pays it", async () => {
    const { invite } = await ask("carol@acme.test");
    const before = await balance("alice");
    await page.open(invite!);
    await fill("tenantId", "carol");
    await press("Claim invite");
    await see("Invite claimed");
    expect(await page.run("location.search")).not.toContain("token");
    await press("Open request");
    await see("Money request");
    await press("Accept (stage)");
    await see("review before money moves");
    await press("Authorize transfer");
    await see("Transfer authorized");
    expect([await balance("carol"), await balance("alice")]).toEqual([8_800, before + 1_200]);
    expect(page.errors).toEqual([]);
  });

  it("declines a request and cancels a payment", async () => {
    const { id } = await ask("bob@acme.test");
    await page.open(`${base}/credits/request/${id}`);
    await press("Decline");
    await see("declined");
    await page.open(`${base}/credits/pay?to=@bobby&amount=1&from=alice`);
    await fill("from", "alice");
    await press("Stage payment");
    await see("review before money moves");
    await press("Cancel");
    await see("No money moved");
    expect(page.errors).toEqual([]);
  });

  it("refuses forms that another website sends", async () => {
    const stageForm = { from: "alice", to: "@bobby", amount: "5" };
    const staged = await fetch(`${base}/credits/pay/stage`, {
      method: "POST",
      body: new URLSearchParams(stageForm),
    });
    const approve = new URL(staged.url);
    const { id } = await ask("bob@acme.test");
    const invited = await ask("dave@acme.test");
    const token = new URL(invited.invite!).searchParams.get("token")!;
    const before = [await balance("alice"), await balance("bob")];

    const forms: [string, Record<string, string>][] = [
      ["/credits/pay/stage", stageForm],
      ["/credits/transfer/confirm", Object.fromEntries(approve.searchParams)],
      [`/credits/request/${id}/accept`, { payerTenantId: "bob" }],
      [`/credits/request/${id}/decline`, { payerTenantId: "bob" }],
      ["/credits/request/invite/claim", { requestId: invited.id, token, tenantId: "mallory" }],
    ];
    for (const [path, fields] of forms) {
      await page.open(evil);
      await page.run(`(() => {
        const form = document.createElement("form");
        form.method = "post";
        form.action = ${JSON.stringify(base + path)};
        for (const [name, value] of Object.entries(${JSON.stringify(fields)})) {
          form.append(Object.assign(document.createElement("input"), { name, value }));
        }
        document.body.append(form);
        form.submit();
      })()`);
      await see("This form was sent from another website, so nothing was changed.");
    }
    expect([await balance("alice"), await balance("bob")]).toEqual(before);
    await page.open(`${base}/credits/request/${id}`);
    await see("Money request · pending");
    await page.open(`${base}/credits/request/${invited.id}`);
    await see("invite pending");
  });

  it("cannot be shown inside another website", async () => {
    await page.open(evil);
    await page.run(`document.body.append(Object.assign(document.createElement("iframe"), {
      src: ${JSON.stringify(`${base}/credits`)}
    }))`);
    for (const end = Date.now() + 5_000; page.errors.length === 0 && Date.now() < end;) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(page.errors.join("\n")).toContain("frame-ancestors 'none'");
  });

  it("keeps the strict policy everywhere else", async () => {
    const policy = async (path: string) =>
      (await fetch(base + path)).headers.get("content-security-policy") ?? "";
    const strict = await policy("/healthz");
    expect(strict).toContain("form-action 'none'");
    for (const path of ["/credits/org", "/credits/ORG?orgId=acme", "/credits/org/keys/issue"]) {
      expect([path, await policy(path)]).toEqual([
        path,
        expect.stringMatching(/default-src 'none'/),
      ]);
      expect(await policy(path)).not.toContain("form-action 'self'");
    }
    const relaxed = await policy("/credits");
    expect(relaxed).toContain("frame-ancestors 'none'");
    expect(relaxed).not.toMatch(/script-src[^;]*unsafe|https?:/);
  });
});

/** The forms under `/credits` move money: who may send them, and what a repeat does. */
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listPendingActions,
  loadPendingAction,
  stagePendingAction,
} from "../compensation/pending-actions.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { crossSitePostRefusal } from "./cross-site-post.js";
import { claimDirectory } from "./directory.js";
import { attachCreditsHateoasRoutes } from "./hateoas-http.js";
import { appendCreditEntry, getCreditAccount } from "./ledger.js";
import { CreditsRequestsService } from "./requests.js";

const ENV = {
  CLAWQL_AUTH_MODE: undefined,
  CLAWQL_CREDITS_ENABLED: "1",
  CLAWQL_CREDITS_P2P_ENABLED: "1",
  CLAWQL_CREDITS_HATEOAS_BASE: "https://pay.example.com",
  CLAWQL_CREDITS_TRANSFER_REQUIRE_TOTP: undefined,
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  CLAWQL_HOME: undefined,
} as const;
const BAD = `x"><img src=x onerror=alert(1)>&'`;

let home: string;
let base: string;
let server: Server;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  home = await mkdtemp(join(tmpdir(), "credits-forms-"));
  process.env.CLAWQL_HOME = home;
  resetPaymentsEffectRuntimeForTests();
  await claimDirectory({ tenantId: "alice", email: "alice@acme.test", handle: "alice" });
  await claimDirectory({ tenantId: "bob", email: "bob@acme.test", handle: "bobby" });
  for (const tenantId of ["alice", "bob"]) {
    await appendCreditEntry(
      { tenantId, deltaCents: 10_000, kind: "topup_settled", grantSource: "topup" },
      process.env
    );
  }
  const app = express();
  app.use(express.json());
  app.use("/credits", express.urlencoded({ extended: false }));
  attachCreditsHateoasRoutes(app);
  server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  resetPaymentsEffectRuntimeForTests();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { accept: "text/html", ...headers },
    body: new URLSearchParams(form),
  });
const page = async (path: string) => {
  const res = await fetch(base + path, { headers: { accept: "text/html" } });
  return { status: res.status, headers: res.headers, html: await res.text() };
};
const balance = async (tenantId: string) =>
  (await getCreditAccount(tenantId, process.env)).balanceCents;
const request = (to: string, note?: string) =>
  runPaymentsEffect(
    Effect.gen(function* () {
      const requests = yield* CreditsRequestsService;
      return yield* requests.create({ requesterTenantId: "bob", to, amountCents: 1_200, note });
    })
  );
const status = async (requestId: string) =>
  (await runPaymentsEffect(
    Effect.gen(function* () {
      return yield* (yield* CreditsRequestsService).get(requestId);
    })
  ))!;
const STAGE = { from: "alice", to: "@bobby", amount: "10" };
/** Stages a payment and returns the fields of its Authorize form. */
async function staged() {
  const location = (await post("/credits/pay/stage", STAGE)).headers.get("location")!;
  const query = new URL(location, base).searchParams;
  return { location, form: { action_id: query.get("action_id")!, code: query.get("code")! } };
}

describe("a form sent by another website", () => {
  const FORGED: Record<string, Record<string, string>> = {
    "cross-site": { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    "another port or subdomain": { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:1" },
    "an older browser": { origin: "https://evil.example" },
    "a hidden origin": { origin: "null" },
  };

  for (const [name, headers] of Object.entries(FORGED)) {
    it(`changes nothing: ${name}`, async () => {
      const { form } = await staged();
      const open = await request("alice@acme.test");
      const invite = await request("new@acme.test");
      const id = open.request.requestId;
      const before = await listPendingActions();

      const claim = { requestId: invite.request.requestId, token: invite.inviteToken! };
      const forms: [string, Record<string, string>][] = [
        ["/credits/pay/stage", STAGE],
        ["/credits/transfer/confirm", form],
        [`/credits/request/${id}/accept`, { payerTenantId: "alice" }],
        [`/credits/request/${id}/decline`, { payerTenantId: "alice" }],
        ["/credits/request/invite/claim", { ...claim, tenantId: "mallory" }],
        ["/credits/org/keys/issue", { orgId: "acme", actorTenantId: "alice" }],
      ];
      for (const [path, body] of forms) {
        const res = await post(path, body, headers);
        expect([path, res.status]).toEqual([path, 403]);
        expect(await res.text()).toContain("nothing was changed");
      }

      expect(await balance("alice")).toBe(10_000);
      expect(await listPendingActions()).toEqual(before);
      expect((await status(id)).status).toBe("pending");
      expect((await status(claim.requestId)).payerTenantId).toBeUndefined();
    });
  }

  it("is told apart from our own pages, proxies and programs", () => {
    const refused = (headers: Record<string, string>, method = "POST") =>
      crossSitePostRefusal({ method, headers } as never) !== null;
    const allowed: Record<string, Record<string, string>> = {
      "our page": { "sec-fetch-site": "same-origin", origin: "null", host: "10.0.0.5:8080" },
      "curl or the CLI": { host: "127.0.0.1:8080" },
      "a program that uses fetch": { "sec-fetch-mode": "cors", host: "127.0.0.1:8080" },
      "same host": { origin: "http://gw.lan:8080", host: "gw.lan:8080" },
      "default port": { origin: "https://gw.example", host: "gw.example:443" },
      "proxy that forwards the host": {
        origin: "https://gw.example",
        host: "10.0.0.5:8080",
        "x-forwarded-host": "gw.example, inner.example",
      },
      "proxy that does not, with the public address configured": {
        origin: "https://pay.example.com",
        host: "10.0.0.5:8080",
      },
    };
    for (const [name, headers] of Object.entries(allowed)) {
      expect([name, refused(headers)]).toEqual([name, false]);
    }
    expect(refused({ origin: "http://gw.lan:9999", host: "gw.lan:8080" })).toBe(true);
    expect(refused({ origin: "https://gw.example.evil.test", host: "gw.example" })).toBe(true);
    expect(refused({ "sec-fetch-site": "cross-site", host: "gw.example" }, "GET")).toBe(false);
  });
});

describe("sending a form twice", () => {
  it("confirm pays once, one after the other and at the same moment", async () => {
    const { location, form } = await staged();
    for (let i = 0; i < 2; i += 1) {
      const res = await post("/credits/transfer/confirm", form);
      expect([res.status, res.headers.get("location")]).toEqual([303, location]);
    }
    expect(await balance("alice")).toBe(9_000);

    const second = await staged();
    const all = await Promise.all(
      Array.from({ length: 8 }, () => post("/credits/transfer/confirm", second.form))
    );
    expect(all.map((res) => res.status)).toEqual(Array(8).fill(303));
    expect([await balance("alice"), await balance("bob")]).toEqual([8_000, 12_000]);
    expect((await page(second.location)).html).toContain("Transfer authorized");
  });

  it("accept stages one transfer, and the request is paid once", async () => {
    for (const atOnce of [false, true]) {
      const { requestId } = (await request("alice@acme.test")).request;
      const send = () => post(`/credits/request/${requestId}/accept`, { payerTenantId: "alice" });
      const replies = atOnce
        ? await Promise.all(Array.from({ length: 6 }, send))
        : [await send(), await send()];
      const targets = new Set(replies.map((res) => `${res.status} ${res.headers.get("location")}`));
      expect([...targets]).toHaveLength(1);

      const actions = (await listPendingActions()).filter((a) => a.args.requestId === requestId);
      expect(actions).toHaveLength(1);
      const form = { action_id: actions[0]!.actionId, code: actions[0]!.confirmationCode };
      await Promise.all([1, 2, 3].map(() => post("/credits/transfer/confirm", form)));
      expect((await status(requestId)).status).toBe("paid");
      expect((await send()).headers.get("location")).toBe([...targets][0]!.slice(4));
    }
    expect([await balance("alice"), await balance("bob")]).toEqual([7_600, 12_400]);
  });

  it("only the payer gets the approve link of an accepted request", async () => {
    const { requestId } = (await request("alice@acme.test")).request;
    await post(`/credits/request/${requestId}/accept`, { payerTenantId: "alice" });
    const other = await post(`/credits/request/${requestId}/accept`, { payerTenantId: "bob" });
    expect([other.status, other.headers.get("location")]).toEqual([400, null]);
    expect(await other.text()).not.toContain("code=");
  });

  it("decline and claim give the same page again", async () => {
    const { requestId } = (await request("alice@acme.test")).request;
    const invite = await request("new@acme.test");
    const claim = {
      requestId: invite.request.requestId,
      token: invite.inviteToken!,
      tenantId: "new",
    };
    for (let i = 0; i < 2; i += 1) {
      const declined = await post(`/credits/request/${requestId}/decline`, {
        payerTenantId: "alice",
      });
      expect(declined.headers.get("location")).toBe(`/credits/request/${requestId}`);
      const claimed = await post("/credits/request/invite/claim", claim);
      expect(claimed.status).toBe(303);
      expect(claimed.headers.get("location")).not.toContain(claim.token);
      expect((await page(claimed.headers.get("location")!)).html).toContain("Invite claimed");
    }
    expect((await status(claim.requestId)).payerTenantId).toBe("new");
  });

  it("does not say that an open invite is claimed", async () => {
    const { requestId } = (await request("new@acme.test")).request;
    const res = await page(`/credits/request/invite?request_id=${requestId}&claimed=1`);
    expect(res.status).toBe(400);
    expect(res.html).not.toContain("Invite claimed");
  });
});

describe("codes and tokens", () => {
  it("a code is only ever in the approve link", async () => {
    const { location, form } = await staged();
    expect(location).toMatch(/^\/credits\/transfer\/approve\?/);
    const wrong = await post("/credits/transfer/confirm", { ...form, code: "wrong" });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).not.toContain(form.code);
    expect(await balance("alice")).toBe(10_000);
  });

  it("no address is passed on, and no page is kept", async () => {
    const { location } = await staged();
    for (const path of [
      location,
      "/credits/request/invite?request_id=r&token=secret",
      "/credits",
    ]) {
      const { headers } = await page(path);
      expect([path, headers.get("referrer-policy"), headers.get("cache-control")]).toEqual([
        path,
        "no-referrer",
        "no-store",
      ]);
    }
  });
});

describe("text that a person can choose", () => {
  it("is escaped on every page and error", async () => {
    const q = encodeURIComponent(BAD);
    const action = await stagePendingAction({
      tool: "payments_credits_transfer_stage",
      kind: "credits_transfer",
      classification: "financial",
      agentId: BAD,
      tenantId: BAD,
      args: { fromTenantId: BAD, toTenantId: `${BAD}2`, amountCents: 100, note: BAD },
    });
    const approve = `/credits/transfer/approve?action_id=${action.actionId}&code=${action.confirmationCode}`;
    await appendCreditEntry(
      { tenantId: BAD, deltaCents: 500, kind: "topup_settled", grantSource: "topup", note: BAD },
      process.env
    );
    const { requestId } = (await request("alice@acme.test", BAD)).request;

    const pages = [
      await page(`/credits?tenant=${q}`),
      await page(`/credits/activity?tenant=${q}`),
      await page(`/credits/topup?tenant=${q}`),
      await page(`/credits/request/new?tenant=${q}`),
      await page(`/credits/pay?tenant=${q}`),
      await page(`/credits/pay?to=${q}&amount=1&note=${q}&from=${q}`),
      await page(`/credits/pay?to=${q}`),
      await page(`/credits/request/invite?request_id=${q}&token=${q}`),
      await page(`/credits/request/${q}`),
      await page(`/credits/request/${requestId}`),
      await page(approve),
      await page(`/credits/transfer/approve?action_id=${q}&code=${q}`),
      await page(`/credits/transfer/cancel?action_id=${q}&code=${q}`),
    ];
    const paid = { action_id: action.actionId, code: action.confirmationCode };
    expect((await post("/credits/transfer/confirm", paid)).status).toBe(303);
    expect((await loadPendingAction(action.actionId))?.status).toBe("executed");
    pages.push(await page(approve));

    for (const [path, form] of [
      ["/credits/pay/stage", { from: BAD, to: BAD, amount: "1" }],
      ["/credits/pay/stage", { from: BAD, to: "@bobby", amount: BAD }],
      ["/credits/transfer/confirm", { action_id: BAD, code: BAD }],
      ["/credits/request/invite/claim", { requestId: BAD, token: BAD, tenantId: BAD, handle: BAD }],
      [`/credits/request/${q}/accept`, { payerTenantId: BAD }],
      [`/credits/request/${q}/decline`, { payerTenantId: BAD }],
    ] as const) {
      const res = await post(path, form);
      expect([path, res.status]).toEqual([path, 400]);
      pages.push({ status: 400, headers: res.headers, html: await res.text() });
    }

    for (const { html } of pages) {
      expect(html).toMatch(/<html/i);
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain(`x">`);
    }
  });

  it("cannot add a second command to one that is copied", async () => {
    const { html } = await page(`/credits/topup?tenant=${encodeURIComponent("x; rm -rf ~")}`);
    expect(html).toContain("--tenant-id 'x; rm -rf ~' --amount");
  });
});

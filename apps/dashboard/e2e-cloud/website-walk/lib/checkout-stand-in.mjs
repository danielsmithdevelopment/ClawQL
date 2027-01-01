/**
 * Test-only stand-in for the paid step: choosing a plan and paying Stripe.
 *
 * Ontologiql Cloud has no approved prices yet, so nobody can buy a plan and the real
 * checkout refuses. This server sits where the website expects checkout. It
 * replaces only the plan choice and the Stripe page. Everything around them is real:
 *   - every request goes to the real gateway first, which checks the sign-in;
 *   - the real gateway must refuse to sell a plan. If it ever stops refusing, this
 *     stand-in fails, because the walk should then use real Stripe test checkout;
 *   - the organization is made by the gateway from a finished checkout, with the same
 *     code Stripe's webhook runs, on the `internal` plan.
 *
 * It is not in any image and only talks to this machine (see the guard below).
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

import {
  assertSafeTestInternalOrgEnv,
  INTERNAL_PLAN_ID,
} from "../../../../../scripts/ops/create-test-internal-org.mjs";

export const NO_PAID_PLAN_ERROR = "plan must be a customer-checkout plan from the price file";

export function assertStandInIsLocal({ gatewayUrl, supabaseUrl, consoleUrl }, env = process.env) {
  assertSafeTestInternalOrgEnv({
    ...env,
    CLAWQL_PUBLIC_GATEWAY_URL: gatewayUrl,
    CLAWQL_SUPABASE_URL: supabaseUrl,
    CLAWQL_CONSOLE_ORIGIN: consoleUrl,
  });
}

/** The parts of a finished Stripe Checkout Session that the webhook reads. */
export function finishedCheckout({ id, orgName, ownerEmail, supabaseUserId }) {
  return {
    id,
    mode: "subscription",
    customer: null,
    subscription: null,
    customer_details: null,
    customer_email: ownerEmail,
    metadata: {
      clawql_provision_org: "1",
      clawql_org_name: orgName,
      clawql_plan: INTERNAL_PLAN_ID,
      clawql_billing_mode: "credits_only",
      clawql_owner_email: ownerEmail,
      clawql_supabase_user_id: supabaseUserId,
    },
  };
}

/**
 * The requests the website's sign-up form makes, without the website. Returns the address
 * the form would send the person to. Used only when the walk starts at the console.
 */
export async function signUpWithoutWebsite(options) {
  const { supabaseUrl, anonKey, checkoutUrl, consoleUrl, email, password, orgName } = options;
  const call = async (url, headers, body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const answer = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${url} answered ${res.status}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const account = await call(
    `${supabaseUrl}/auth/v1/signup`,
    { apikey: anonKey, authorization: `Bearer ${anonKey}` },
    { email, password }
  );
  const checkout = await call(
    `${checkoutUrl}/payments/checkout/session`,
    { authorization: `Bearer ${account.access_token}` },
    {
      plan: "pro",
      orgName,
      ownerEmail: email,
      newCompany: true,
      billingMode: "stripe_checkout",
      successUrl: `${consoleUrl}/login?next=${encodeURIComponent("/?checkout=complete")}`,
      cancelUrl: `${consoleUrl}/login`,
    }
  );
  return checkout.url;
}

const page = (id) => `<!doctype html><html lang="en"><meta charset="utf-8">
<title>Test stand-in for checkout</title>
<body style="font:16px/1.5 system-ui;max-width:34rem;margin:12vh auto;padding:0 1.5rem">
<p style="color:#92400e;font-weight:600">Test only. This page is not part of the product.</p>
<h1 style="font-size:1.5rem">Plan choice and Stripe checkout go here</h1>
<p>Prices are not approved, so this walk does not cover choosing a plan or paying.</p>
<form method="post" action="/checkout/${id}/finish">
<button style="font:inherit;padding:.7rem 1.1rem;border:0;border-radius:.5rem;background:#0f172a;color:#fff">
Continue with the internal test plan</button></form></body></html>`;

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startCheckoutStandIn(options) {
  const { port, gatewayUrl, supabaseUrl, consoleUrl, anonKey, provisionToken } = options;
  assertStandInIsLocal(options);
  const pending = new Map();
  const state = { refusals: 0, orgIds: [] };

  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization",
  };
  const json = (res, status, body) =>
    res
      .writeHead(status, { "content-type": "application/json", ...cors })
      .end(JSON.stringify(body));

  async function openCheckout(req, res) {
    const body = await readBody(req);
    const authorization = req.headers.authorization ?? "";
    const real = await fetch(`${gatewayUrl}/payments/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body,
    });
    const answer = await real.json().catch(() => ({}));
    if (real.status !== 400 || answer.error !== NO_PAID_PLAN_ERROR) {
      return json(res, 500, {
        error: `Real checkout answered ${real.status} (${answer.error ?? "no error"}) instead of refusing to sell a plan. Switch this walk to Stripe test checkout.`,
      });
    }
    state.refusals += 1;

    const who = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, authorization },
    });
    const user = await who.json().catch(() => ({}));
    if (!who.ok || !user.id) return json(res, 401, { error: "Sign-in was not accepted." });

    const wanted = JSON.parse(body);
    if (new URL(wanted.successUrl).origin !== new URL(consoleUrl).origin) {
      return json(res, 400, { error: `Unexpected return address ${wanted.successUrl}` });
    }
    const id = `cs_walk_${randomBytes(12).toString("hex")}`;
    pending.set(id, {
      successUrl: wanted.successUrl,
      checkout: finishedCheckout({
        id,
        orgName: wanted.orgName,
        ownerEmail: user.email,
        supabaseUserId: user.id,
      }),
    });
    json(res, 201, { kind: "checkout", id, url: `http://127.0.0.1:${port}/checkout/${id}` });
  }

  async function finishCheckout(id, res) {
    const entry = pending.get(id);
    if (!entry) return json(res, 404, { error: "Unknown checkout" });
    const made = await fetch(`${gatewayUrl}/payments/provision-org-from-checkout`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${provisionToken}` },
      body: JSON.stringify({ session: entry.checkout }),
    });
    const answer = await made.json().catch(() => ({}));
    if (made.status !== 201) {
      return json(res, 502, {
        error: `Organization was not created: ${answer.error || made.status}`,
      });
    }
    state.orgIds.push(answer.orgId);
    res.writeHead(303, { location: entry.successUrl }).end();
  }

  const server = createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://checkout");
      const checkout = /^\/checkout\/(cs_walk_[0-9a-f]+)(\/finish)?$/.exec(pathname);
      if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
      if (req.method === "POST" && pathname === "/payments/checkout/session") {
        return await openCheckout(req, res);
      }
      if (req.method === "GET" && pathname === "/payments/checkout/options") {
        const real = await fetch(`${gatewayUrl}${pathname}`, {
          headers: { authorization: req.headers.authorization ?? "" },
        });
        return json(res, real.status, await real.json());
      }
      if (req.method === "GET" && checkout && !checkout[2] && pending.has(checkout[1])) {
        return res
          .writeHead(200, { "content-type": "text/html; charset=utf-8" })
          .end(page(checkout[1]));
      }
      if (req.method === "POST" && checkout?.[2]) return await finishCheckout(checkout[1], res);
      json(res, 404, { error: "not found" });
    } catch (cause) {
      json(res, 500, { error: String(cause) });
    }
  });
  await new Promise((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return { server, state };
}

/**
 * HTTP pages for credits pay + request deep links. Every successful POST redirects, so that
 * refreshing the next page never sends a form again.
 * Mount with {@link attachCreditsHateoasRoutes} on the MCP HTTP gateway.
 *
 * Money movement still requires stage → confirm (accept only stages).
 */

import { Effect } from "effect";
import type { Express, NextFunction, Request, Response } from "express";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import {
  assertPendingCode,
  loadPendingAction,
  PendingActionsService,
  savePendingAction,
} from "../compensation/pending-actions.js";
import { CreditsActivityService, type ActivityItem } from "./activity.js";
import { isCreditsTransferTotpRequired } from "./config.js";
import { CreditsService } from "./credits-service.js";
import {
  buildClawqlPayUri,
  buildPayDeepLink,
  buildPayQrPayload,
  buildRequestDeepLink,
  parsePayDeepLinkQuery,
  payCliHint,
  payHateoasEnvelope,
  type PayDeepLink,
} from "./deeplinks.js";
import { CreditsDirectoryService } from "./directory.js";
import {
  renderCreditsActivityHtml,
  renderCreditsHateoasPage,
  renderCreditsMiniHomeHtml,
  renderCreditsPayComposeHtml,
  renderCreditsRequestComposeHtml,
  renderCreditsTopupHtml,
  renderCreditsTransferApproveHtml,
  renderCreditsTransferCancelledHtml,
  renderCreditsTransferConfirmedHtml,
  renderQrSvg,
  wantsHtml,
  type MiniHomeRecentItem,
} from "./hateoas-html.js";
import {
  createCreditsHateoasAuthMiddleware,
  type CreditsHateoasAuthOptions,
} from "./hateoas-auth.js";
import { refuseCrossSitePosts } from "./cross-site-post.js";
import { CreditsRequestsService, publicMoneyRequest, type MoneyRequest } from "./requests.js";
import { attachCpcDashboardRoutes } from "../provisioning/dashboard-http.js";

/** Sync HTML escape used inside `Effect.sync` render bodies at the Express edge. */
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Run a pure (env-only) render/deeplink Effect at the Express host boundary. */
const runHtmlSync = <A>(program: Effect.Effect<A>): A => Effect.runSync(program);

function tenantFromQuery(req: Request): string {
  const q = req.query as Record<string, string | undefined>;
  return String(q.tenant ?? q.tenantId ?? "default").trim() || "default";
}

function recentFromFeed(items: ActivityItem[]): MiniHomeRecentItem[] {
  return items.slice(0, 8).map((item) => {
    const signed = item.amountCents;
    const dollars = Math.abs(signed) / 100;
    const sign = signed > 0 ? "+" : signed < 0 ? "−" : "";
    const who = item.counterpartyLabel ?? item.counterpartyTenantId ?? "";
    let title: string;
    switch (item.kind) {
      case "transfer_sent":
        title = who ? `Sent to ${who}` : "Sent";
        break;
      case "transfer_received":
        title = who ? `From ${who}` : "Received";
        break;
      case "request_out":
        title = who ? `Request → ${who}` : "Request out";
        break;
      case "request_in":
        title = who ? `Request ← ${who}` : "Request in";
        break;
      case "topup":
        title = "Top up";
        break;
      default:
        title = item.kind.replace(/_/g, " ");
    }
    if (item.note) title = `${title} · ${item.note}`;
    return {
      title,
      when: item.ts.slice(0, 10),
      amountLabel: `${sign}$${dollars.toFixed(2)}`,
      positive: signed > 0,
      href: item.requestId ? `/credits/request/${item.requestId}` : undefined,
    };
  });
}

async function homeHtml(tenantId: string): Promise<string> {
  try {
    const feed = await runPaymentsEffect(
      Effect.gen(function* () {
        const activity = yield* CreditsActivityService;
        return yield* activity.getFeed({ tenantId, limit: 5, filter: "money" });
      })
    );
    return runHtmlSync(
      renderCreditsMiniHomeHtml({
        tenantId: feed.tenantId,
        label: feed.label,
        balanceCents: feed.balanceCents,
        recent: recentFromFeed(feed.items),
      })
    );
  } catch {
    return runHtmlSync(
      renderCreditsMiniHomeHtml({
        tenantId,
        balanceCents: 0,
        recent: [],
      })
    );
  }
}

function payPageHtml(pay: PayDeepLink): Effect.Effect<string> {
  return Effect.gen(function* () {
    const envelope = yield* payHateoasEnvelope(pay);
    const cli = yield* payCliHint(pay);
    const clawql = yield* buildClawqlPayUri(pay);
    const qrQs = new URLSearchParams({
      to: pay.to,
      ...(pay.amountUsd != null ? { amount: String(pay.amountUsd) } : {}),
      ...(pay.note ? { note: pay.note } : {}),
    }).toString();
    const amountLabel = pay.amountUsd != null ? `$${Number(pay.amountUsd).toFixed(2)}` : "Credits";

    const body = `
    <a class="back" href="/credits">← Home</a>
    <div class="topbar" style="margin-top:0.75rem">
      <h1 class="brand">Ontologi<span>ql</span></h1>
    </div>
    <section class="hero" aria-label="Payment">
      <p class="amount">${esc(amountLabel)}</p>
      <p class="payee">to <strong>${esc(pay.to)}</strong>${pay.note ? ` · ${esc(pay.note)}` : ""}</p>
      <p class="lede">Stage here, then authorize with the magic link — or confirm in the CLI.</p>
      ${
        pay.amountUsd != null
          ? `<form method="post" action="/credits/pay/stage" class="compose-grid">
        <input type="hidden" name="to" value="${esc(pay.to)}" />
        <input type="hidden" name="amount" value="${esc(String(pay.amountUsd))}" />
        ${pay.note ? `<input type="hidden" name="note" value="${esc(pay.note)}" />` : ""}
        <label>From tenant
          <input name="from" value="${esc(pay.fromTenantId ?? "")}" required placeholder="your-tenant" autocomplete="username" />
        </label>
        <div class="cta-row">
          <button class="primary" type="submit">Stage payment</button>
          <a class="btn ghost" href="${esc(clawql)}">Open clawql://</a>
        </div>
      </form>`
          : `<div class="cta-row">
        <a class="btn" href="${esc(clawql)}">Open clawql://</a>
      </div>`
      }
    </section>
    <div class="visual" aria-label="Payment QR">
      <img alt="Payment QR code" width="280" height="280" src="/credits/qr.svg?${esc(qrQs)}" />
    </div>
    <div class="meta-block">
      <details>
        <summary>CLI &amp; details</summary>
        <pre>${esc(cli)}</pre>
        <p class="muted">Scheme: <code>${esc(clawql)}</code></p>
      </details>
    </div>
  `;
    return yield* renderCreditsHateoasPage({
      title: "Pay with Ontologiql",
      heading: "Ontologiql",
      summary: envelope.summary,
      bodyHtml: body,
      envelope,
      hideLinksPanel: true,
    });
  });
}

function invitePageHtml(token: string, requestId: string): Effect.Effect<string> {
  const body = `
    <a class="back" href="/credits">← Home</a>
    <div class="topbar" style="margin-top:0.75rem">
      <h1 class="brand">Ontologi<span>ql</span></h1>
    </div>
    <section class="hero">
      <h1 class="page-title" style="margin-top:0">Invite</h1>
      <p class="lede">Join and link this money request to your directory identity.</p>
      <p class="payee">Request <code>${esc(requestId)}</code></p>
      <form method="post" action="/credits/request/invite/claim" class="compose-grid">
        <input type="hidden" name="token" value="${esc(token)}" />
        <input type="hidden" name="requestId" value="${esc(requestId)}" />
        <label>Tenant id <input name="tenantId" required autocomplete="username" placeholder="your-tenant" /></label>
        <label>Email <input name="email" type="email" autocomplete="email" placeholder="optional if invite email known" /></label>
        <label>Optional @username <input name="handle" type="text" autocomplete="nickname" placeholder="optional" /></label>
        <div class="cta-row"><button class="primary" type="submit">Claim invite</button></div>
      </form>
    </section>
  `;
  return renderCreditsHateoasPage({
    title: "Credits invite",
    heading: "Ontologiql",
    summary: "Join Ontologiql and link this request to your tenant.",
    bodyHtml: body,
    hideLinksPanel: true,
  });
}

/** Shown without sign-in, like the invite itself, so it names nothing but the request. */
function inviteClaimedPageHtml(requestId: string): Effect.Effect<string> {
  return renderCreditsHateoasPage({
    title: "Invite claimed",
    bodyHtml: `
    <section class="hero">
      <h1 class="page-title" style="margin-top:0">Invite claimed</h1>
      <p class="lede">This money request is linked to a tenant. Open it to accept or decline.</p>
      <div class="cta-row"><a class="btn" href="${requestPath(requestId)}">Open request</a></div>
    </section>`,
    hideLinksPanel: true,
  });
}

function requestPageHtml(reqRow: MoneyRequest): Effect.Effect<string> {
  return Effect.gen(function* () {
    const amountUsd = (reqRow.amountCents / 100).toFixed(2);
    const self = yield* buildRequestDeepLink({ requestId: reqRow.requestId });
    const body = `
    <a class="back" href="/credits">← Home</a>
    <div class="topbar" style="margin-top:0.75rem">
      <h1 class="brand">Ontologi<span>ql</span></h1>
    </div>
    <section class="hero">
      <p class="lede">Money request · ${esc(reqRow.status)}.${
        reqRow.status === "pending" ? " Accept stages payment; authorize with the magic link." : ""
      }</p>
      <p class="amount">$${esc(amountUsd)}</p>
      <p class="payee">from <strong>${esc(reqRow.requesterTenantId)}</strong>
        → ${esc(reqRow.payerTenantId ?? "invite pending")}${reqRow.note ? ` · ${esc(reqRow.note)}` : ""}</p>
      ${
        reqRow.status === "pending"
          ? `
      <form method="post" action="/credits/request/${esc(reqRow.requestId)}/accept" class="compose-grid">
        <label>Payer tenant id <input name="payerTenantId" value="${esc(reqRow.payerTenantId ?? "")}" required /></label>
        <div class="cta-row">
          <button class="primary" type="submit">Accept (stage)</button>
        </div>
      </form>
      <form method="post" action="/credits/request/${esc(reqRow.requestId)}/decline" class="compose-grid">
        <label>Payer tenant id <input name="payerTenantId" value="${esc(reqRow.payerTenantId ?? "")}" required /></label>
        <div class="cta-row"><button type="submit" class="btn ghost">Decline</button></div>
      </form>`
          : ""
      }
      ${
        reqRow.stagedTransferActionId
          ? `<p class="note">Staged: <code>${esc(reqRow.stagedTransferActionId)}</code></p>`
          : ""
      }
    </section>
    <div class="meta-block">
      <p class="muted">After accept: open the magic link, or <code>ontologiql payments credits transfer --confirm --action-id … --code …</code></p>
    </div>
  `;
    return yield* renderCreditsHateoasPage({
      title: `Request ${reqRow.requestId}`,
      heading: "Ontologiql",
      summary: `$${amountUsd} · ${reqRow.status}`,
      bodyHtml: body,
      envelope: {
        ok: true,
        kind: "credits.request",
        summary: `Request ${reqRow.requestId}`,
        data: publicMoneyRequest(reqRow) as unknown as Record<string, unknown>,
        links: { self, approval_url: self },
        approval_url: self,
      },
      hideLinksPanel: true,
    });
  });
}

function requestPath(requestId: string): string {
  return `/credits/request/${encodeURIComponent(requestId)}`;
}

const getRequest = (requestId: string): Promise<MoneyRequest | undefined> =>
  runPaymentsEffect(
    Effect.gen(function* () {
      const requests = yield* CreditsRequestsService;
      return yield* requests.get(requestId);
    })
  );

/** The address of the existing approve link, and the only one that may hold a code. */
function approvePath(actionId: string, code: string): string {
  return `/credits/transfer/approve?${new URLSearchParams({ action_id: actionId, code })}`;
}

function sendFormError(res: Response, title: string, cause: unknown): void {
  res
    .status(400)
    .type("html")
    .send(
      runHtmlSync(
        renderCreditsHateoasPage({
          title,
          bodyHtml: `<h1 class="page-title">${esc(title)}</h1>
          <p class="err">${esc(cause instanceof Error ? cause.message : String(cause))}</p>
          <p class="note"><a href="/credits">Back home</a></p>`,
          hideLinksPanel: true,
        })
      )
    );
}

function sendJsonOrHtml(
  req: Request,
  res: Response,
  html: string,
  json: unknown,
  status = 200
): void {
  if (Effect.runSync(wantsHtml(req.get("accept") ?? undefined))) {
    res.status(status).type("html").send(html);
    return;
  }
  res.status(status).json(json);
}

/**
 * Attach GET/POST routes under `/credits/*` for deep-link landing + forms.
 * When gateway auth is apiKey/oidc (or CLAWQL_CREDITS_HATEOAS_REQUIRE_AUTH=1),
 * non-public paths require ATR claims; stage/confirm also honor MFA financial policy.
 */
export function attachCreditsHateoasRoutes(
  app: Express,
  options: CreditsHateoasAuthOptions = {}
): void {
  app.use("/credits", createCreditsHateoasAuthMiddleware(options));
  app.use("/credits", refuseCrossSitePosts(options.env));
  app.use("/credits", (_req: Request, res: Response, next: NextFunction) => {
    // Some addresses hold a code or an invite token.
    res.setHeader("Referrer-Policy", "no-referrer");
    // "Back" must load the page again, not show a form that was already used.
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // CPC self-serve dashboard (plan, keys, usage, agents, traces)
  attachCpcDashboardRoutes(app, { env: options.env });

  app.get("/credits", async (req: Request, res: Response) => {
    res.type("html").send(await homeHtml(tenantFromQuery(req)));
  });
  app.get("/credits/ui", async (req: Request, res: Response) => {
    res.type("html").send(await homeHtml(tenantFromQuery(req)));
  });

  app.get("/credits/topup", (req: Request, res: Response) => {
    res.type("html").send(runHtmlSync(renderCreditsTopupHtml(tenantFromQuery(req))));
  });

  app.get("/credits/activity", async (req: Request, res: Response) => {
    const tenantId = tenantFromQuery(req);
    try {
      const feed = await runPaymentsEffect(
        Effect.gen(function* () {
          const activity = yield* CreditsActivityService;
          return yield* activity.getFeed({ tenantId, limit: 40, filter: "money" });
        })
      );
      res.type("html").send(
        runHtmlSync(
          renderCreditsActivityHtml({
            tenantId: feed.tenantId,
            label: feed.label,
            balanceCents: feed.balanceCents,
            recent: recentFromFeed(feed.items),
          })
        )
      );
    } catch (e) {
      res
        .status(500)
        .type("text/plain")
        .send(e instanceof Error ? e.message : String(e));
    }
  });

  app.get("/credits/pay", (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      if (!String(q.to ?? "").trim()) {
        res.type("html").send(runHtmlSync(renderCreditsPayComposeHtml(tenantFromQuery(req))));
        return;
      }
      const pay = Effect.runSync(parsePayDeepLinkQuery(q));
      const html = runHtmlSync(payPageHtml(pay));
      sendJsonOrHtml(req, res, html, Effect.runSync(payHateoasEnvelope(pay)));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).type("text/plain").send(msg);
    }
  });

  app.get("/credits/qr.svg", async (req: Request, res: Response) => {
    try {
      const pay = Effect.runSync(
        parsePayDeepLinkQuery(req.query as Record<string, string | undefined>)
      );
      const svg = await Effect.runPromise(
        Effect.flatMap(buildPayQrPayload(pay), (payload) => renderQrSvg(payload))
      );
      res.type("image/svg+xml").send(svg);
    } catch (e) {
      res
        .status(400)
        .type("text/plain")
        .send(e instanceof Error ? e.message : String(e));
    }
  });

  app.post("/credits/pay/stage", async (req: Request, res: Response) => {
    try {
      const to = String(req.body?.to ?? "").trim();
      const fromTenantId = String(req.body?.from ?? req.body?.fromTenantId ?? "").trim();
      const amountRaw = String(req.body?.amount ?? "").trim();
      const note = String(req.body?.note ?? "").trim();
      const amountUsd = Number(amountRaw);
      if (!to || !fromTenantId) throw new Error("from and to are required");
      if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new Error("amount must be > 0");
      const staged = await runPaymentsEffect(
        Effect.gen(function* () {
          const directory = yield* CreditsDirectoryService;
          const credits = yield* CreditsService;
          const recipient = yield* directory.resolveRecipient(to);
          return yield* credits.stageTransfer({
            fromTenantId,
            toTenantId: recipient.tenantId,
            amountCents: Math.round(amountUsd * 100),
            ...(note ? { note } : {}),
          });
        })
      );
      res.redirect(303, approvePath(staged.actionId, staged.confirmationCode));
    } catch (e) {
      sendFormError(res, "Could not stage the payment", e);
    }
  });

  app.get("/credits/transfer/approve", async (req: Request, res: Response) => {
    try {
      const actionId = String(req.query.action_id ?? req.query.actionId ?? "").trim();
      const code = String(req.query.code ?? "").trim();
      if (!actionId || !code) {
        res
          .status(400)
          .type("html")
          .send(
            runHtmlSync(
              renderCreditsHateoasPage({
                title: "Authorize",
                heading: "Missing parameters",
                bodyHtml: "<p>Add <code>?action_id=…&amp;code=…</code> from your magic link.</p>",
                hideLinksPanel: true,
              })
            )
          );
        return;
      }
      const record = await assertPendingCode(actionId, code);
      if (record.kind !== "credits_transfer") {
        throw new Error(`action is kind=${record.kind}; expected credits_transfer`);
      }
      const amountCents = Number(record.args.amountCents ?? 0);
      const transferId = record.result?.transferId;
      if (record.status === "executed" && typeof transferId === "string") {
        res.type("html").send(
          runHtmlSync(
            renderCreditsTransferConfirmedHtml({
              fromTenantId: String(record.args.fromTenantId ?? record.agentId),
              toTenantId: String(record.args.toTenantId ?? ""),
              amountUsd: amountCents / 100,
              transferId,
            })
          )
        );
        return;
      }
      res.type("html").send(
        runHtmlSync(
          renderCreditsTransferApproveHtml({
            actionId: record.actionId,
            code: record.confirmationCode,
            fromTenantId: String(record.args.fromTenantId ?? record.agentId),
            toTenantId: String(record.args.toTenantId ?? ""),
            amountUsd: amountCents / 100,
            note: typeof record.args.note === "string" ? record.args.note : undefined,
            expiresAt: record.expiresAt,
            totpRequired: Effect.runSync(isCreditsTransferTotpRequired()),
            status: record.status,
          })
        )
      );
    } catch (e) {
      res
        .status(400)
        .type("html")
        .send(
          runHtmlSync(
            renderCreditsHateoasPage({
              title: "Authorize",
              heading: "Invalid magic link",
              bodyHtml: `<p class="err">${esc(e instanceof Error ? e.message : String(e))}</p>`,
              hideLinksPanel: true,
            })
          )
        );
    }
  });

  app.post("/credits/transfer/confirm", async (req: Request, res: Response) => {
    const actionId = String(
      req.body?.action_id ?? req.body?.actionId ?? req.query.action_id ?? ""
    ).trim();
    const code = String(req.body?.code ?? req.query.code ?? "").trim();
    const totp = String(req.body?.totp ?? "").trim();
    try {
      await runPaymentsEffect(
        Effect.gen(function* () {
          const credits = yield* CreditsService;
          return yield* credits.confirmTransfer({
            actionId,
            code,
            ...(totp ? { totp } : {}),
          });
        })
      );
    } catch (e) {
      // The second of two quick clicks can fail, for example on a used TOTP code, after the
      // first one paid. Show the payment then, not an error.
      const record = await assertPendingCode(actionId, code).catch(() => undefined);
      if (record?.status !== "executed") {
        sendFormError(res, "Could not confirm", e);
        return;
      }
    }
    res.redirect(303, approvePath(actionId, code));
  });

  app.get("/credits/transfer/cancel", async (req: Request, res: Response) => {
    try {
      const actionId = String(req.query.action_id ?? req.query.actionId ?? "").trim();
      const code = String(req.query.code ?? "").trim();
      const record = await assertPendingCode(actionId, code);
      if (record.kind !== "credits_transfer") {
        throw new Error(`action is kind=${record.kind}; expected credits_transfer`);
      }
      if (record.status === "pending") {
        await savePendingAction({
          ...record,
          status: "cancelled",
          cancelledAt: new Date().toISOString(),
        });
      } else if (record.status === "executed") {
        throw new Error("Transfer already executed — cannot cancel");
      }
      res.type("html").send(runHtmlSync(renderCreditsTransferCancelledHtml(actionId)));
    } catch (e) {
      res
        .status(400)
        .type("html")
        .send(
          runHtmlSync(
            renderCreditsHateoasPage({
              title: "Cancel failed",
              heading: "Could not cancel",
              bodyHtml: `<p class="err">${esc(e instanceof Error ? e.message : String(e))}</p>`,
              hideLinksPanel: true,
            })
          )
        );
    }
  });

  app.get("/credits/request/new", (req: Request, res: Response) => {
    res.type("html").send(runHtmlSync(renderCreditsRequestComposeHtml(tenantFromQuery(req))));
  });

  app.get("/credits/request/invite", async (req: Request, res: Response) => {
    const token = String(req.query.token ?? "").trim();
    const requestId = String(req.query.request_id ?? req.query.requestId ?? "").trim();
    if (!token && requestId && req.query.claimed === "1") {
      const row = await getRequest(requestId);
      if (row?.payerTenantId) {
        res.type("html").send(runHtmlSync(inviteClaimedPageHtml(row.requestId)));
        return;
      }
    }
    if (!token || !requestId) {
      res
        .status(400)
        .type("html")
        .send(
          runHtmlSync(
            renderCreditsHateoasPage({
              title: "Invite",
              heading: "Missing parameters",
              bodyHtml: "<p>Add <code>?request_id=…&amp;token=…</code> from your invite URL.</p>",
            })
          )
        );
      return;
    }
    res.type("html").send(runHtmlSync(invitePageHtml(token, requestId)));
  });

  app.get("/credits/request/:requestId", async (req: Request, res: Response) => {
    const requestId = String(req.params.requestId ?? "").trim();
    const row = await getRequest(requestId);
    if (!row) {
      res
        .status(404)
        .type("html")
        .send(
          runHtmlSync(
            renderCreditsHateoasPage({
              title: "Not found",
              heading: "Request not found",
              bodyHtml: `<p>No request <code>${esc(requestId)}</code>.</p>`,
            })
          )
        );
      return;
    }
    const html = runHtmlSync(requestPageHtml(row));
    const self = Effect.runSync(buildRequestDeepLink({ requestId }));
    sendJsonOrHtml(req, res, html, {
      ok: true,
      kind: "credits.request",
      data: publicMoneyRequest(row),
      links: { self },
      approval_url: self,
    });
  });

  app.post("/credits/request/invite/claim", async (req: Request, res: Response) => {
    const token = String(req.body?.token ?? "").trim();
    const requestId = String(req.body?.requestId ?? req.body?.request_id ?? "").trim();
    const tenantId = String(req.body?.tenantId ?? "").trim();
    const email = String(req.body?.email ?? "").trim();
    const handleRaw = String(req.body?.handle ?? "").trim();
    try {
      await runPaymentsEffect(
        Effect.gen(function* () {
          const requests = yield* CreditsRequestsService;
          return yield* requests.claimInvite({
            requestId,
            token,
            tenantId,
            ...(email ? { email } : {}),
            ...(handleRaw ? { handle: handleRaw } : {}),
          });
        })
      );
    } catch (e) {
      const row = await getRequest(requestId).catch(() => undefined);
      if (!row?.payerTenantId) {
        sendFormError(res, "Could not claim the invite", e);
        return;
      }
    }
    // The token is not needed any more, so it is not in this address.
    res.redirect(
      303,
      `/credits/request/invite?${new URLSearchParams({ request_id: requestId, claimed: "1" })}`
    );
  });

  app.post("/credits/request/:requestId/accept", async (req: Request, res: Response) => {
    const requestId = String(req.params.requestId ?? "").trim();
    const payerTenantId = String(req.body?.payerTenantId ?? "").trim();
    /** A repeated accept goes to the transfer that the first one staged, never to a new one. */
    const alreadyAccepted = async (): Promise<string | undefined> => {
      const row = await getRequest(requestId);
      if (row?.status !== "accepted" && row?.status !== "paid") return undefined;
      if (row.payerTenantId !== payerTenantId || !row.stagedTransferActionId) return undefined;
      const action = await loadPendingAction(row.stagedTransferActionId);
      return action && approvePath(action.actionId, action.confirmationCode);
    };
    try {
      const earlier = await alreadyAccepted();
      if (earlier) {
        res.redirect(303, earlier);
        return;
      }
      const staged = await runPaymentsEffect(
        Effect.gen(function* () {
          const requests = yield* CreditsRequestsService;
          const credits = yield* CreditsService;
          const pendingActions = yield* PendingActionsService;
          const reqRow = yield* requests.get(requestId);
          if (!reqRow) return yield* Effect.fail(new Error("Unknown request id"));
          if (reqRow.status === "expired") return yield* Effect.fail(new Error("Request expired"));
          if (reqRow.status !== "pending") {
            return yield* Effect.fail(new Error(`Request is ${reqRow.status}`));
          }
          if (!reqRow.payerTenantId) {
            return yield* Effect.fail(
              new Error(
                "Payer has not joined yet — claim the invite first: ontologiql payments credits request claim-invite …"
              )
            );
          }
          if (reqRow.payerTenantId !== payerTenantId) {
            return yield* Effect.fail(new Error("Only the payer can accept this request"));
          }
          const stagedResult = yield* credits.stageTransfer({
            fromTenantId: reqRow.payerTenantId,
            toTenantId: reqRow.requesterTenantId,
            amountCents: reqRow.amountCents,
            note: reqRow.note ?? `Payment for request ${reqRow.requestId}`,
            correlationId: reqRow.correlationId,
            requestId: reqRow.requestId,
          });
          yield* requests
            .markAccepted({
              requestId: reqRow.requestId,
              payerTenantId,
              stagedTransferActionId: stagedResult.actionId,
            })
            .pipe(
              Effect.tapError(() => Effect.ignore(pendingActions.delete(stagedResult.actionId)))
            );
          return stagedResult;
        })
      );
      res.redirect(303, approvePath(staged.actionId, staged.confirmationCode));
    } catch (e) {
      const earlier = await alreadyAccepted().catch(() => undefined);
      if (earlier) res.redirect(303, earlier);
      else sendFormError(res, "Could not accept the request", e);
    }
  });

  app.post("/credits/request/:requestId/decline", async (req: Request, res: Response) => {
    const requestId = String(req.params.requestId ?? "").trim();
    const payerTenantId = String(req.body?.payerTenantId ?? "").trim();
    try {
      await runPaymentsEffect(
        Effect.gen(function* () {
          const requests = yield* CreditsRequestsService;
          return yield* requests.decline({ requestId, payerTenantId });
        })
      );
    } catch (e) {
      const row = await getRequest(requestId).catch(() => undefined);
      if (row?.status !== "declined" || row.payerTenantId !== payerTenantId) {
        sendFormError(res, "Could not decline the request", e);
        return;
      }
    }
    res.redirect(303, requestPath(requestId));
  });
}

/** @deprecated Use attachCreditsHateoasRoutes — kept for discoverability. */
export const creditsPayDeepLinkPath = (input: PayDeepLink): Effect.Effect<string> =>
  Effect.map(buildPayDeepLink(input), (url) =>
    url.replace(/^[^?]*/, (p) => {
      const idx = p.indexOf("/credits/");
      return idx >= 0 ? p.slice(idx) : "/credits/pay";
    })
  );

/**
 * Unified transactional email templates and delivery for Ontologiql.
 *
 * Reuses the same Resend / webhook / dry-run provider configuration as
 * `invite-email.ts`, with clean plain-text and HTML versions and
 * `ontologiql.com` sender defaults.
 */

import { Context, Data, Effect, Layer } from "effect";
import {
  creditsInviteEmailProvider,
  isCreditsInviteEmailDryRun,
  type InviteEmailProvider,
  type InviteEmailResult,
} from "./invite-email.js";

export const DEFAULT_TRANSACTIONAL_EMAIL_FROM = "Ontologiql <noreply@ontologiql.com>";

function parseTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const n = value.trim().toLowerCase();
  return n === "1" || n === "true" || n === "yes" || n === "on";
}

function parseFalsey(value: string | undefined): boolean {
  if (value === undefined) return false;
  const n = value.trim().toLowerCase();
  return n === "0" || n === "false" || n === "no" || n === "off";
}

export function isTransactionalEmailDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  if (parseFalsey(env.CLAWQL_EMAIL_DRY_RUN)) return false;
  if (parseTruthy(env.CLAWQL_EMAIL_DRY_RUN)) return true;
  if (parseFalsey(env.CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN)) return false;
  if (parseTruthy(env.CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN)) return true;
  return isCreditsInviteEmailDryRun(env);
}

export function transactionalEmailProvider(
  env: NodeJS.ProcessEnv = process.env
): InviteEmailProvider {
  if (isTransactionalEmailDryRun(env)) return "dry-run";
  const raw = (env.CLAWQL_EMAIL_PROVIDER ?? env.CLAWQL_TEAM_INVITE_EMAIL_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  if (raw === "webhook" || raw === "resend" || raw === "dry-run") return raw;
  if (
    env.CLAWQL_EMAIL_RESEND_API_KEY?.trim() ||
    env.CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim()
  ) {
    return "resend";
  }
  if (
    env.CLAWQL_EMAIL_WEBHOOK_URL?.trim() ||
    env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_URL?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim()
  ) {
    return "webhook";
  }
  return creditsInviteEmailProvider(env);
}

export function transactionalEmailFrom(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CLAWQL_EMAIL_FROM?.trim() ||
    env.CLAWQL_TEAM_INVITE_EMAIL_FROM?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_FROM?.trim() ||
    DEFAULT_TRANSACTIONAL_EMAIL_FROM
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtmlLayout(input: {
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly cta?: { readonly label: string; readonly url: string };
  readonly footerNote?: string;
}): string {
  const bodyHtml = input.paragraphs
    .map((p) => `  <p style="margin:0 0 12px;line-height:1.5">${escapeHtml(p)}</p>`)
    .join("\n");
  const ctaHtml = input.cta
    ? [
        `  <p style="margin:16px 0"><a href="${escapeHtml(input.cta.url)}" style="display:inline-block;background:#0d6e62;color:#ffffff;padding:10px 16px;text-decoration:none;border-radius:4px;font-weight:600">${escapeHtml(input.cta.label)}</a></p>`,
        `  <p style="font-size:0.85rem;color:#3d5a54;word-break:break-all;margin:0 0 12px">${escapeHtml(input.cta.url)}</p>`,
      ].join("\n")
    : "";
  const footerHtml = input.footerNote
    ? `  <p style="font-size:0.8rem;color:#3d5a54;margin:16px 0 0">${escapeHtml(input.footerNote)}</p>`
    : "";
  return `<!DOCTYPE html>
<html><body style="font-family:Georgia,serif;color:#0b1f1c;background:#f4fbf8;padding:24px">
  <h1 style="font-size:1.4rem;margin:0 0 12px">Ontologiql</h1>
  <h2 style="font-size:1.1rem;margin:0 0 12px">${escapeHtml(input.heading)}</h2>
${bodyHtml}
${ctaHtml}
${footerHtml}
</body></html>`.trim();
}

export type TransactionalEmailKind =
  | "invite"
  | "verify"
  | "reset"
  | "payment_failed"
  | "budget_reached"
  | "security_change"
  | "deletion";

export type TransactionalEmailInput =
  | {
      readonly kind: "invite";
      readonly toEmail: string;
      readonly orgId: string;
      readonly orgName?: string;
      readonly invitedByLabel?: string;
      readonly orgRole?: string;
      readonly acceptUrl: string;
      readonly expiresAt?: string;
    }
  | {
      readonly kind: "verify";
      readonly toEmail: string;
      readonly verifyUrl: string;
      readonly displayName?: string;
      readonly expiresAt?: string;
    }
  | {
      readonly kind: "reset";
      readonly toEmail: string;
      readonly resetUrl: string;
      readonly expiresAt?: string;
    }
  | {
      readonly kind: "payment_failed";
      readonly toEmail: string;
      readonly orgId: string;
      readonly orgName?: string;
      readonly amountDueUsd: number;
      readonly invoiceId?: string;
      readonly attemptCount?: number;
      readonly nextRetryDate?: string;
      readonly billingUrl: string;
    }
  | {
      readonly kind: "budget_reached";
      readonly toEmail: string;
      readonly orgId: string;
      readonly orgName?: string;
      readonly spentUsd: number;
      readonly budgetUsd: number;
      readonly percentUsed?: number;
      readonly usageUrl: string;
    }
  | {
      readonly kind: "security_change";
      readonly toEmail: string;
      readonly orgId?: string;
      readonly orgName?: string;
      readonly changeSummary: string;
      readonly actorLabel?: string;
      readonly occurredAt?: string;
      readonly settingsUrl: string;
    }
  | {
      readonly kind: "deletion";
      readonly toEmail: string;
      readonly orgId: string;
      readonly orgName?: string;
      readonly stage: "reminder" | "confirmed";
      readonly day?: 1 | 60 | 83;
      readonly deletionDate: string;
      readonly exportUrl?: string;
      readonly billingUrl?: string;
      readonly deletionRef?: string;
    };

export type TransactionalEmailPayload = {
  readonly kind: TransactionalEmailKind;
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly meta: {
    readonly kind: TransactionalEmailKind;
    readonly orgId?: string;
    readonly provider: InviteEmailProvider;
    readonly dryRun: boolean;
  };
};

export function buildTransactionalEmail(
  input: TransactionalEmailInput,
  env: NodeJS.ProcessEnv = process.env
): TransactionalEmailPayload {
  const to = input.toEmail.trim().toLowerCase();
  const from = transactionalEmailFrom(env);
  const provider = transactionalEmailProvider(env);
  const dryRun = provider === "dry-run" || isTransactionalEmailDryRun(env);

  switch (input.kind) {
    case "invite": {
      const orgName = input.orgName?.trim() || input.orgId;
      const fromLabel = input.invitedByLabel?.trim() || "A teammate";
      const role = input.orgRole?.trim() || "member";
      const subject = `${fromLabel} invited you to ${orgName} on Ontologiql`;
      const paragraphs = [
        `${fromLabel} invited you to join ${orgName} on Ontologiql as ${role}.`,
        ...(input.expiresAt ? [`This invite expires: ${input.expiresAt}`] : []),
        `Sign in with ${to}, then open the link below to accept.`,
      ];
      const text = [
        ...paragraphs,
        "",
        input.acceptUrl,
        "",
        "If you did not expect this invite, you can ignore this message.",
        "— Ontologiql",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: `Join ${orgName}`,
        paragraphs,
        cta: { label: "Accept invite", url: input.acceptUrl },
        footerNote: `You must sign in as ${to} to accept. If you did not expect this invite, ignore this email.`,
      });
      return {
        kind: "invite",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "invite", orgId: input.orgId, provider, dryRun },
      };
    }

    case "verify": {
      const greeting = input.displayName?.trim() ? `Hi ${input.displayName.trim()},` : "Hi,";
      const subject = "Verify your email for Ontologiql";
      const paragraphs = [
        greeting,
        "Confirm your email address to finish setting up your Ontologiql account.",
        ...(input.expiresAt ? [`This verification link expires: ${input.expiresAt}`] : []),
      ];
      const text = [
        ...paragraphs,
        "",
        "Verify your email:",
        input.verifyUrl,
        "",
        "If you did not create an Ontologiql account, you can ignore this message.",
        "— Ontologiql",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: "Verify your email address",
        paragraphs,
        cta: { label: "Verify email", url: input.verifyUrl },
        footerNote: "If you did not request this email, you can safely ignore it.",
      });
      return {
        kind: "verify",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "verify", provider, dryRun },
      };
    }

    case "reset": {
      const subject = "Reset your Ontologiql password";
      const paragraphs = [
        "We received a request to reset the password for your Ontologiql account.",
        ...(input.expiresAt ? [`This reset link expires: ${input.expiresAt}`] : []),
        "Open the link below to choose a new password. The link works once.",
      ];
      const text = [
        ...paragraphs,
        "",
        "Reset password:",
        input.resetUrl,
        "",
        "If you did not request a password reset, you can ignore this message and your password will stay unchanged.",
        "— Ontologiql",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: "Reset your password",
        paragraphs,
        cta: { label: "Reset password", url: input.resetUrl },
        footerNote:
          "If you did not request a password reset, ignore this email and your password will remain unchanged.",
      });
      return {
        kind: "reset",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "reset", provider, dryRun },
      };
    }

    case "payment_failed": {
      const orgName = input.orgName?.trim() || input.orgId;
      const amount = `$${input.amountDueUsd.toFixed(2)}`;
      const subject = `Action required: payment failed for ${orgName} on Ontologiql`;
      const paragraphs = [
        `A payment of ${amount} for ${orgName} could not be completed.`,
        ...(input.invoiceId ? [`Invoice: ${input.invoiceId}`] : []),
        ...(typeof input.attemptCount === "number" && input.attemptCount > 0
          ? [`Attempt: ${input.attemptCount}`]
          : []),
        ...(input.nextRetryDate
          ? [`Next automatic retry: ${input.nextRetryDate}.`]
          : ["Update your payment method to avoid any interruption to paid access."]),
      ];
      const text = [
        ...paragraphs,
        "",
        "Update payment method or pay invoice:",
        input.billingUrl,
        "",
        "— Ontologiql Billing",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: `Payment failed for ${orgName}`,
        paragraphs,
        cta: { label: "Update payment method", url: input.billingUrl },
        footerNote: "Questions about this invoice? Contact Ontologiql support.",
      });
      return {
        kind: "payment_failed",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "payment_failed", orgId: input.orgId, provider, dryRun },
      };
    }

    case "budget_reached": {
      const orgName = input.orgName?.trim() || input.orgId;
      const pct =
        input.percentUsed ?? Math.round((input.spentUsd / Math.max(input.budgetUsd, 0.01)) * 100);
      const subject = `Budget alert: ${orgName} reached ${pct}% of its monthly Ontologiql budget`;
      const paragraphs = [
        `${orgName} has spent $${input.spentUsd.toFixed(2)} of its $${input.budgetUsd.toFixed(2)} monthly budget (${pct}%).`,
        "Review usage and adjust your monthly budget in Usage & billing.",
      ];
      const text = [
        ...paragraphs,
        "",
        "Open Usage & billing:",
        input.usageUrl,
        "",
        "— Ontologiql",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: `Monthly budget reached (${pct}%)`,
        paragraphs,
        cta: { label: "Open Usage & billing", url: input.usageUrl },
        footerNote:
          "You received this alert because you are a billing admin for this organization.",
      });
      return {
        kind: "budget_reached",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "budget_reached", orgId: input.orgId, provider, dryRun },
      };
    }

    case "security_change": {
      const scope = input.orgName?.trim() || input.orgId || "your account";
      const subject = `Security notice for ${scope} on Ontologiql`;
      const paragraphs = [
        `A security change was recorded for ${scope}: ${input.changeSummary.trim()}.`,
        ...(input.actorLabel?.trim() ? [`Actor: ${input.actorLabel.trim()}`] : []),
        ...(input.occurredAt?.trim() ? [`Time (UTC): ${input.occurredAt.trim()}`] : []),
        "If you recognize this change, no action is needed. If not, review your security settings and revoke any unrecognized keys or sessions immediately.",
      ];
      const text = [
        ...paragraphs,
        "",
        "Review security settings:",
        input.settingsUrl,
        "",
        "— Ontologiql Security",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: "Security change recorded",
        paragraphs,
        cta: { label: "Review security settings", url: input.settingsUrl },
        footerNote:
          "If you did not authorize this change, sign out other devices and contact your administrator.",
      });
      return {
        kind: "security_change",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "security_change", orgId: input.orgId, provider, dryRun },
      };
    }

    case "deletion": {
      const orgName = input.orgName?.trim() || input.orgId;
      if (input.stage === "confirmed") {
        const subject = `Ontologiql deletion confirmed for ${orgName}`;
        const paragraphs = [
          `Organization ${orgName} (${input.orgId}) has been deleted as of ${input.deletionDate}.`,
          ...(input.deletionRef ? [`Deletion reference: ${input.deletionRef}`] : []),
          "Document text, threads, notes, and credentials have been removed. Only required audit and invoice records without document text are retained.",
        ];
        const text = [...paragraphs, "", "— Ontologiql"].join("\n");
        const html = renderHtmlLayout({
          heading: `Deletion confirmed for ${orgName}`,
          paragraphs,
          footerNote: "Keep your deletion reference for compliance records.",
        });
        return {
          kind: "deletion",
          to,
          from,
          subject,
          text,
          html,
          meta: { kind: "deletion", orgId: input.orgId, provider, dryRun },
        };
      }

      const dayNote = input.day
        ? `This is the day ${input.day} reminder for organization ${orgName} (${input.orgId}).`
        : `Reminder for organization ${orgName} (${input.orgId}).`;
      const subject = `Ontologiql organization data will be deleted on ${input.deletionDate}`;
      const paragraphs = [
        dayNote,
        "Paid access has ended. The organization is read-only. Export stays available.",
        `If you do not pay again, the organization will be deleted on ${input.deletionDate}.`,
        "Paying again before that date restores full access.",
      ];
      const ctaUrl = input.billingUrl || input.exportUrl;
      const ctaLabel = input.billingUrl ? "Restore access" : "Export data";
      const text = [
        ...paragraphs,
        ...(input.exportUrl ? ["", `Export your data: ${input.exportUrl}`] : []),
        ...(input.billingUrl ? ["", `Restore paid access: ${input.billingUrl}`] : []),
        "",
        "— Ontologiql",
      ].join("\n");
      const html = renderHtmlLayout({
        heading: `Organization scheduled for deletion on ${input.deletionDate}`,
        paragraphs,
        cta: ctaUrl ? { label: ctaLabel, url: ctaUrl } : undefined,
        footerNote:
          "Export remains available while the organization is in the 90-day read-only window.",
      });
      return {
        kind: "deletion",
        to,
        from,
        subject,
        text,
        html,
        meta: { kind: "deletion", orgId: input.orgId, provider, dryRun },
      };
    }
  }
}

export type SendTransactionalEmailOptions = {
  readonly dryRun?: boolean;
  readonly provider?: InviteEmailProvider;
  readonly fetchImpl?: typeof fetch;
};

async function sendTransactionalEmailImpl(
  input: TransactionalEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTransactionalEmailOptions = {}
): Promise<InviteEmailResult> {
  const payload = buildTransactionalEmail(input, env);
  const dryRun =
    options.dryRun === true ||
    (options.dryRun !== false && (payload.meta.dryRun || options.provider === "dry-run"));
  const provider: InviteEmailProvider = dryRun
    ? "dry-run"
    : (options.provider ?? transactionalEmailProvider(env));

  const base: InviteEmailResult = {
    ok: true,
    provider,
    dryRun: provider === "dry-run",
    to: payload.to,
    subject: payload.subject,
    previewText: payload.text,
  };

  if (provider === "dry-run") {
    return { ...base, messageId: `dry-run-${payload.kind}` };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ...base, ok: false, error: "fetch is not available in this runtime" };
  }

  try {
    if (provider === "webhook") {
      const url =
        env.CLAWQL_EMAIL_WEBHOOK_URL?.trim() ||
        env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_URL?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim();
      if (!url) {
        return { ...base, ok: false, error: "Email webhook URL is not configured" };
      }
      const token =
        env.CLAWQL_EMAIL_WEBHOOK_TOKEN?.trim() ||
        env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_TOKEN?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN?.trim();
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          type: `ontologiql.email.${payload.kind}`,
          to: payload.to,
          from: payload.from,
          subject: payload.subject,
          text: payload.text,
          html: payload.html,
          meta: payload.meta,
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return {
          ...base,
          ok: false,
          error: `webhook HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
        };
      }
      let messageId: string | undefined;
      try {
        const json = (await res.json()) as { id?: string; messageId?: string };
        messageId = json.messageId ?? json.id;
      } catch {
        /* optional */
      }
      return { ...base, messageId: messageId ?? `webhook-${payload.kind}` };
    }

    if (provider === "resend") {
      const apiKey =
        env.CLAWQL_EMAIL_RESEND_API_KEY?.trim() ||
        env.CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim();
      if (!apiKey) {
        return { ...base, ok: false, error: "Resend API key is not configured" };
      }
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: payload.from,
          to: [payload.to],
          subject: payload.subject,
          text: payload.text,
          html: payload.html,
        }),
      });
      const bodyText = await res.text();
      if (!res.ok) {
        return {
          ...base,
          ok: false,
          error: `resend HTTP ${res.status}: ${bodyText.slice(0, 200)}`,
        };
      }
      let messageId: string | undefined;
      try {
        messageId = (JSON.parse(bodyText) as { id?: string }).id;
      } catch {
        /* optional */
      }
      return { ...base, messageId };
    }

    return { ...base, ok: false, error: `Unknown email provider ${provider}` };
  } catch (e) {
    return {
      ...base,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export class TransactionalEmailError extends Data.TaggedError("TransactionalEmailError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export class TransactionalEmailService extends Context.Service<
  TransactionalEmailService,
  {
    readonly build: (
      input: TransactionalEmailInput
    ) => Effect.Effect<TransactionalEmailPayload, TransactionalEmailError>;
    readonly send: (
      input: TransactionalEmailInput,
      options?: SendTransactionalEmailOptions
    ) => Effect.Effect<InviteEmailResult, TransactionalEmailError>;
  }
>()("clawql/TransactionalEmailService") {}

export function transactionalEmailLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<TransactionalEmailService> {
  const run = <A>(reason: string, task: () => Promise<A> | A) =>
    Effect.tryPromise({
      try: async () => task(),
      catch: (cause) =>
        cause instanceof TransactionalEmailError
          ? cause
          : new TransactionalEmailError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    TransactionalEmailService,
    TransactionalEmailService.of({
      build: (input) =>
        run("Failed to build transactional email", () => buildTransactionalEmail(input, env)),
      send: (input, options) =>
        run("Failed to send transactional email", () =>
          sendTransactionalEmailImpl(input, env, options ?? {})
        ),
    })
  );
}

export function sendTransactionalEmailEffect(
  input: TransactionalEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTransactionalEmailOptions = {}
): Effect.Effect<InviteEmailResult, Error> {
  return Effect.tryPromise({
    try: () => sendTransactionalEmailImpl(input, env, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export async function sendTransactionalEmail(
  input: TransactionalEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTransactionalEmailOptions = {}
): Promise<InviteEmailResult> {
  return Effect.runPromise(sendTransactionalEmailEffect(input, env, options));
}

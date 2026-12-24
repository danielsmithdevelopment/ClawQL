/**
 * Daily cancelled-org retention: reminder emails and (after T35) deletion.
 * The real sender uses the same provider as invite email.
 */
import { Effect } from "effect";
import { billingRulesEnabled } from "../credits/config.js";
import {
  creditsInviteEmailFrom,
  creditsInviteEmailProvider,
  isCreditsInviteEmailDryRun,
} from "../credits/invite-email.js";
import {
  runCancelledOrgRetention,
  type CancelledOrgRetentionResult,
  type RetentionEmailSender,
} from "./cancelled-org-retention.js";
import { alertDanielBilling } from "./billing-alerts.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function sendCancelledOrgRetentionEmail(
  input: {
    readonly orgId: string;
    readonly toEmail: string;
    readonly day: 1 | 60 | 83;
    readonly deletionAtUnix: number;
  },
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<{ ok: boolean; error?: string }> {
  const toEmail = input.toEmail.trim();
  if (!toEmail) return { ok: false, error: "no billing admin email" };
  if (isCreditsInviteEmailDryRun(env)) {
    return { ok: false, error: "email dry-run is on; reminder was not sent" };
  }
  const provider = creditsInviteEmailProvider(env);
  if (provider === "dry-run") {
    return { ok: false, error: "no live email provider configured" };
  }
  const from = creditsInviteEmailFrom(env);
  const deletionDate = new Date(input.deletionAtUnix * 1000).toISOString().slice(0, 10);
  const subject = `Ontologiql organization data will be deleted on ${deletionDate}`;
  const text = [
    `This is the day ${input.day} reminder for organization ${input.orgId}.`,
    `Paid access has ended. The organization is read-only. Export stays available.`,
    `If you do not pay again, the organization will be deleted on ${deletionDate}.`,
  ].join("\n");

  try {
    if (provider === "webhook") {
      const url = env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim();
      if (!url) return { ok: false, error: "CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL not set" };
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN?.trim()
            ? { authorization: `Bearer ${env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN.trim()}` }
            : {}),
        },
        body: JSON.stringify({
          type: "billing.cancelled_org.reminder",
          to: toEmail,
          from,
          subject,
          text,
          meta: { orgId: input.orgId, day: input.day, deletionAtUnix: input.deletionAtUnix },
        }),
      });
      if (!res.ok) return { ok: false, error: `webhook HTTP ${res.status}` };
      return { ok: true };
    }
    if (provider === "resend") {
      const apiKey = env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim();
      if (!apiKey)
        return { ok: false, error: "CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY not set" };
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ from, to: [toEmail], subject, text }),
      });
      if (!res.ok) return { ok: false, error: `resend HTTP ${res.status}` };
      return { ok: true };
    }
    return { ok: false, error: `unknown email provider ${provider}` };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

export const sendCancelledOrgRetentionEmailEffect = (
  input: Parameters<RetentionEmailSender>[0],
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ ok: boolean; error?: string }> =>
  Effect.tryPromise({
    try: () => sendCancelledOrgRetentionEmail(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.catch((error: Error) => Effect.succeed({ ok: false as const, error: error.message }))
  );

export function startCancelledOrgRetentionDailyJob(input?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly nowUnix?: () => number;
  readonly intervalMs?: number;
  readonly sendEmail?: RetentionEmailSender;
  readonly run?: (args: {
    env: NodeJS.ProcessEnv;
    nowUnix: number;
    sendEmail: RetentionEmailSender;
  }) => Promise<CancelledOrgRetentionResult>;
}): () => void {
  const env = input?.env ?? process.env;
  if (!Effect.runSync(billingRulesEnabled(env))) {
    return () => undefined;
  }
  const intervalMs = input?.intervalMs ?? DAY_MS;
  const sendEmail = input?.sendEmail ?? ((payload) => sendCancelledOrgRetentionEmail(payload, env));
  const run =
    input?.run ??
    ((args) =>
      runCancelledOrgRetention({
        env: args.env,
        nowUnix: args.nowUnix,
        sendEmail: args.sendEmail,
      }));

  const tick = () => {
    const nowUnix = input?.nowUnix?.() ?? Math.floor(Date.now() / 1000);
    void run({ env, nowUnix, sendEmail })
      .then((result) => {
        const alerts = [...result.alerts];
        if (alerts.length > 0) {
          return alertDanielBilling(alerts, env);
        }
        return undefined;
      })
      .catch((cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        return alertDanielBilling(
          [`Cancelled-org retention job failed: ${message}`],
          env
        );
      });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

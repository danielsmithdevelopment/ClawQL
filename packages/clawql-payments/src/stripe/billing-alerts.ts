/**
 * Billing retention / job alerts for Daniel (stderr + optional webhook email).
 */
import {
  creditsInviteEmailFrom,
  creditsInviteEmailProvider,
  isCreditsInviteEmailDryRun,
} from "../credits/invite-email.js";

export async function alertDanielBilling(
  messages: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<void> {
  const unique = [...new Set(messages.map((m) => m.trim()).filter(Boolean))];
  if (unique.length === 0) return;
  for (const line of unique) {
    console.error(`[clawql-billing-alert] ${line}`);
  }
  const to =
    env.CLAWQL_BILLING_ALERT_EMAIL?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_ALERT_TO?.trim() ||
    "";
  if (!to) return;
  if (isCreditsInviteEmailDryRun(env)) return;
  const provider = creditsInviteEmailProvider(env);
  if (provider === "dry-run") return;
  const from = creditsInviteEmailFrom(env);
  const subject = "Ontologiql billing retention alert";
  const text = unique.join("\n");

  try {
    if (provider === "webhook") {
      const url = env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim();
      if (!url) return;
      await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN?.trim()
            ? { authorization: `Bearer ${env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN.trim()}` }
            : {}),
        },
        body: JSON.stringify({
          type: "billing.alert",
          to,
          from,
          subject,
          text,
        }),
      });
      return;
    }
    if (provider === "resend") {
      const apiKey = env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim();
      if (!apiKey) return;
      await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
      });
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(`[clawql-billing-alert] failed to deliver alert email: ${message}`);
  }
}

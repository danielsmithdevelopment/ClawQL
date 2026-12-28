/**
 * Transactional email for org team invites.
 *
 * Reuses the Resend / webhook / dry-run adapters from credits invite email.
 * Default remains dry-run until CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN=0 (or credits
 * dry-run is off) and a provider key is configured.
 *
 * Managed Cloud documents Resend as the team-invite subprocessor when live send
 * is enabled — see docs/legal/DRAFT-subprocessors.md and /data-handling.
 */

import { Context, Data, Effect, Layer } from "effect";
import {
  creditsInviteEmailProvider,
  isCreditsInviteEmailDryRun,
  type InviteEmailProvider,
  type InviteEmailResult,
} from "./invite-email.js";
import { DEFAULT_TRANSACTIONAL_EMAIL_FROM } from "./transactional-email.js";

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

/** Master enable for team invite send (still dry-runs unless provider is live). */
export function isTeamInviteEmailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAWQL_TEAM_INVITE_EMAIL !== undefined) {
    return parseTruthy(env.CLAWQL_TEAM_INVITE_EMAIL);
  }
  // Fall through to credits invite email flag when team-specific unset.
  return parseTruthy(env.CLAWQL_CREDITS_INVITE_EMAIL);
}

export function isTeamInviteEmailDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  if (parseFalsey(env.CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN)) return false;
  if (parseTruthy(env.CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN)) return true;
  if (parseFalsey(env.CLAWQL_EMAIL_DRY_RUN)) return false;
  if (parseTruthy(env.CLAWQL_EMAIL_DRY_RUN)) return true;
  return isCreditsInviteEmailDryRun(env);
}

export function teamInviteEmailProvider(env: NodeJS.ProcessEnv = process.env): InviteEmailProvider {
  if (isTeamInviteEmailDryRun(env)) return "dry-run";
  const raw = (env.CLAWQL_TEAM_INVITE_EMAIL_PROVIDER ?? env.CLAWQL_EMAIL_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  if (raw === "webhook" || raw === "resend" || raw === "dry-run") return raw;
  if (
    env.CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY?.trim() ||
    env.CLAWQL_EMAIL_RESEND_API_KEY?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim()
  ) {
    return "resend";
  }
  if (
    env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_URL?.trim() ||
    env.CLAWQL_EMAIL_WEBHOOK_URL?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim()
  ) {
    return "webhook";
  }
  return creditsInviteEmailProvider(env);
}

export function teamInviteEmailFrom(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CLAWQL_TEAM_INVITE_EMAIL_FROM?.trim() ||
    env.CLAWQL_EMAIL_FROM?.trim() ||
    env.CLAWQL_CREDITS_INVITE_EMAIL_FROM?.trim() ||
    DEFAULT_TRANSACTIONAL_EMAIL_FROM
  );
}

export type TeamInviteEmailInput = {
  readonly toEmail: string;
  readonly acceptUrl: string;
  readonly orgId: string;
  readonly orgName?: string;
  readonly invitedByLabel?: string;
  readonly orgRole?: string;
  readonly expiresAt?: string;
  /** Cleartext token — email body only; never persist. */
  readonly inviteToken?: string;
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type TeamInviteEmailPayload = {
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly meta: {
    readonly orgId: string;
    readonly acceptUrl: string;
    readonly provider: InviteEmailProvider;
    readonly dryRun: boolean;
  };
};

export function buildTeamInviteEmail(
  input: TeamInviteEmailInput,
  env: NodeJS.ProcessEnv = process.env
): TeamInviteEmailPayload {
  const orgName = input.orgName?.trim() || input.orgId;
  const fromLabel = input.invitedByLabel?.trim() || "A teammate";
  const role = input.orgRole?.trim() || "member";
  const subject =
    env.CLAWQL_TEAM_INVITE_EMAIL_SUBJECT?.trim() ||
    `${fromLabel} invited you to ${orgName} on Ontologiql`;

  const lines = [
    `${fromLabel} invited you to join ${orgName} on Ontologiql as ${role}.`,
    input.expiresAt ? `This invite expires: ${input.expiresAt}` : undefined,
    "",
    "Sign in with this same email address, then open the invite link to accept:",
    input.acceptUrl,
    "",
    "If you did not expect this invite, you can ignore this message.",
    "— Ontologiql",
  ].filter((l): l is string => l !== undefined);

  const text = lines.join("\n");
  const html = `
<!DOCTYPE html>
<html><body style="font-family:Georgia,serif;color:#0b1f1c;background:#f4fbf8;padding:24px">
  <h1 style="font-size:1.4rem;margin:0 0 8px">Ontologiql</h1>
  <p>${escapeHtml(fromLabel)} invited you to join <strong>${escapeHtml(orgName)}</strong> as ${escapeHtml(role)}.</p>
  ${input.expiresAt ? `<p style="color:#3d5a54">Expires: ${escapeHtml(input.expiresAt)}</p>` : ""}
  <p><a href="${escapeHtml(input.acceptUrl)}" style="display:inline-block;background:#0d6e62;color:#fff;padding:10px 16px;text-decoration:none;border-radius:4px">Accept invite</a></p>
  <p style="font-size:0.85rem;color:#3d5a54;word-break:break-all">${escapeHtml(input.acceptUrl)}</p>
  <p style="font-size:0.8rem;color:#3d5a54">You must sign in as ${escapeHtml(input.toEmail.trim().toLowerCase())} to accept.</p>
</body></html>`.trim();

  const provider = teamInviteEmailProvider(env);
  return {
    to: input.toEmail.trim().toLowerCase(),
    from: teamInviteEmailFrom(env),
    subject,
    text,
    html,
    meta: {
      orgId: input.orgId,
      acceptUrl: input.acceptUrl,
      provider,
      dryRun: provider === "dry-run" || isTeamInviteEmailDryRun(env),
    },
  };
}

export type SendTeamInviteEmailOptions = {
  readonly dryRun?: boolean;
  readonly provider?: InviteEmailProvider;
  readonly fetchImpl?: typeof fetch;
};

async function sendTeamInviteEmailImpl(
  input: TeamInviteEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTeamInviteEmailOptions = {}
): Promise<InviteEmailResult> {
  const payload = buildTeamInviteEmail(input, env);
  const dryRun =
    options.dryRun === true ||
    (options.dryRun !== false && (payload.meta.dryRun || options.provider === "dry-run"));
  const provider: InviteEmailProvider = dryRun
    ? "dry-run"
    : (options.provider ?? teamInviteEmailProvider(env));

  const base: InviteEmailResult = {
    ok: true,
    provider,
    dryRun: provider === "dry-run",
    to: payload.to,
    subject: payload.subject,
    previewText: payload.text,
  };

  if (provider === "dry-run") {
    return { ...base, messageId: `dry-run-team-${input.orgId}` };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ...base, ok: false, error: "fetch is not available in this runtime" };
  }

  try {
    if (provider === "webhook") {
      const url =
        env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_URL?.trim() ||
        env.CLAWQL_EMAIL_WEBHOOK_URL?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL?.trim();
      if (!url) {
        return { ...base, ok: false, error: "team invite email webhook URL not set" };
      }
      const token =
        env.CLAWQL_TEAM_INVITE_EMAIL_WEBHOOK_TOKEN?.trim() ||
        env.CLAWQL_EMAIL_WEBHOOK_TOKEN?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_TOKEN?.trim();
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          type: "org.team.invite",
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
      return { ...base, messageId: `webhook-team-${input.orgId}` };
    }

    if (provider === "resend") {
      const apiKey =
        env.CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY?.trim() ||
        env.CLAWQL_EMAIL_RESEND_API_KEY?.trim() ||
        env.CLAWQL_CREDITS_INVITE_EMAIL_RESEND_API_KEY?.trim();
      if (!apiKey) {
        return { ...base, ok: false, error: "Resend API key not set for team invites" };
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

    return { ...base, ok: false, error: `Unknown provider ${provider}` };
  } catch (e) {
    return {
      ...base,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export function shouldSendTeamInviteEmail(
  options: { sendEmail?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (options.sendEmail === false) return false;
  if (options.sendEmail === true) return true;
  return isTeamInviteEmailEnabled(env);
}

export class TeamInviteEmailError extends Data.TaggedError("TeamInviteEmailError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export class TeamInviteEmailService extends Context.Service<
  TeamInviteEmailService,
  {
    readonly build: (
      input: TeamInviteEmailInput
    ) => Effect.Effect<TeamInviteEmailPayload, TeamInviteEmailError>;
    readonly send: (
      input: TeamInviteEmailInput,
      options?: SendTeamInviteEmailOptions
    ) => Effect.Effect<InviteEmailResult, TeamInviteEmailError>;
  }
>()("clawql/TeamInviteEmailService") {}

export function teamInviteEmailLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<TeamInviteEmailService> {
  const run = <A>(reason: string, task: () => Promise<A> | A) =>
    Effect.tryPromise({
      try: async () => task(),
      catch: (cause) =>
        cause instanceof TeamInviteEmailError
          ? cause
          : new TeamInviteEmailError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    TeamInviteEmailService,
    TeamInviteEmailService.of({
      build: (input) =>
        run("Failed to build team invite email", () => buildTeamInviteEmail(input, env)),
      send: (input, options) =>
        run("Failed to send team invite email", () =>
          sendTeamInviteEmailImpl(input, env, options ?? {})
        ),
    })
  );
}

export function sendTeamInviteEmailEffect(
  input: TeamInviteEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTeamInviteEmailOptions = {}
): Effect.Effect<InviteEmailResult, Error> {
  return Effect.tryPromise({
    try: () => sendTeamInviteEmailImpl(input, env, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export async function sendTeamInviteEmail(
  input: TeamInviteEmailInput,
  env: NodeJS.ProcessEnv = process.env,
  options: SendTeamInviteEmailOptions = {}
): Promise<InviteEmailResult> {
  return Effect.runPromise(sendTeamInviteEmailEffect(input, env, options));
}

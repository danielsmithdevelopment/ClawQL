import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  buildTransactionalEmail,
  DEFAULT_TRANSACTIONAL_EMAIL_FROM,
  sendTransactionalEmail,
  transactionalEmailFrom,
  transactionalEmailLiveLayer,
  TransactionalEmailService,
  type TransactionalEmailInput,
} from "./transactional-email.js";
import { buildTeamInviteEmail, teamInviteEmailFrom } from "./team-invite-email.js";
import { creditsInviteEmailFrom } from "./invite-email.js";

describe("transactional email templates & delivery", () => {
  it("defaults sender to ontologiql.com across all transactional helpers", () => {
    expect(DEFAULT_TRANSACTIONAL_EMAIL_FROM).toBe("Ontologiql <noreply@ontologiql.com>");
    expect(transactionalEmailFrom({})).toBe("Ontologiql <noreply@ontologiql.com>");
    expect(teamInviteEmailFrom({})).toBe("Ontologiql <noreply@ontologiql.com>");
    expect(creditsInviteEmailFrom({})).toContain("@ontologiql.com");
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly input: TransactionalEmailInput;
    readonly expectSubject: RegExp;
    readonly expectText: RegExp;
  }> = [
    {
      label: "invite",
      input: {
        kind: "invite",
        toEmail: "Alice@Example.COM",
        orgId: "org_acme",
        orgName: 'Acme <script>alert("x")</script>',
        invitedByLabel: "Dana",
        orgRole: "member",
        acceptUrl: "https://cloud.ontologiql.com/invite?token=abc&invite_id=inv_1",
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
      expectSubject: /Dana invited you/,
      expectText: /https:\/\/cloud\.ontologiql\.com\/invite\?token=abc/,
    },
    {
      label: "verify",
      input: {
        kind: "verify",
        toEmail: "Alice@Example.COM",
        displayName: "Alice",
        verifyUrl: "https://cloud.ontologiql.com/auth/callback?token_hash=v1&type=signup",
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
      expectSubject: /Verify your email/i,
      expectText: /token_hash=v1/,
    },
    {
      label: "reset",
      input: {
        kind: "reset",
        toEmail: "Alice@Example.COM",
        resetUrl: "https://cloud.ontologiql.com/auth/callback?token_hash=r1&type=recovery",
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
      expectSubject: /Reset your Ontologiql password/i,
      expectText: /works once/i,
    },
    {
      label: "payment_failed",
      input: {
        kind: "payment_failed",
        toEmail: "Billing@Example.COM",
        orgId: "org_acme",
        orgName: "Acme Corp",
        amountDueUsd: 49,
        invoiceId: "in_123",
        attemptCount: 2,
        nextRetryDate: "2027-01-05",
        billingUrl: "https://cloud.ontologiql.com/usage",
      },
      expectSubject: /payment failed/i,
      expectText: /\$49\.00/,
    },
    {
      label: "budget_reached",
      input: {
        kind: "budget_reached",
        toEmail: "Admin@Example.COM",
        orgId: "org_acme",
        orgName: "Acme Corp",
        spentUsd: 100,
        budgetUsd: 100,
        usageUrl: "https://cloud.ontologiql.com/usage",
      },
      expectSubject: /Budget alert.*100%/i,
      expectText: /\$100\.00 of its \$100\.00/,
    },
    {
      label: "security_change",
      input: {
        kind: "security_change",
        toEmail: "Admin@Example.COM",
        orgId: "org_acme",
        orgName: "Acme Corp",
        changeSummary: "New passkey enrolled",
        actorLabel: "Dana",
        occurredAt: "2026-12-27T12:00:00.000Z",
        settingsUrl: "https://cloud.ontologiql.com/settings",
      },
      expectSubject: /Security notice/i,
      expectText: /New passkey enrolled/,
    },
    {
      label: "deletion reminder",
      input: {
        kind: "deletion",
        toEmail: "Admin@Example.COM",
        orgId: "org_acme",
        orgName: "Acme Corp",
        stage: "reminder",
        day: 83,
        deletionDate: "2027-03-01",
        exportUrl: "https://cloud.ontologiql.com/settings",
        billingUrl: "https://cloud.ontologiql.com/usage",
      },
      expectSubject: /deleted on 2027-03-01/i,
      expectText: /day 83 reminder/i,
    },
    {
      label: "deletion confirmed",
      input: {
        kind: "deletion",
        toEmail: "Admin@Example.COM",
        orgId: "org_acme",
        orgName: "Acme Corp",
        stage: "confirmed",
        deletionDate: "2027-03-01",
        deletionRef: "ref_abc123",
      },
      expectSubject: /deletion confirmed/i,
      expectText: /ref_abc123/,
    },
  ];

  for (const tc of cases) {
    it(`builds clean plain-text and escaped HTML for ${tc.label}`, () => {
      const payload = buildTransactionalEmail(tc.input, {});
      expect(payload.from).toBe("Ontologiql <noreply@ontologiql.com>");
      expect(payload.to).toBe(tc.input.toEmail.trim().toLowerCase());
      expect(payload.subject).toMatch(tc.expectSubject);
      expect(payload.text).toMatch(tc.expectText);
      expect(payload.text).not.toContain("<!DOCTYPE");
      expect(payload.text).not.toContain("<a href=");
      expect(payload.html).toContain("<!DOCTYPE html>");
      expect(payload.html).not.toContain("<script>");
    });
  }

  it("SEC-04: shows names with markup, quotes and emoji as text in every email", () => {
    const hostile = `<script>alert(1)</script><img src=x onerror="alert(2)"> O'Brien "Ops" \u{1F680}`;
    const asText =
      "&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;alert(2)&quot;&gt; ";
    const names = ["orgName", "invitedByLabel", "displayName", "changeSummary", "actorLabel"];
    for (const { label, input } of cases) {
      const named = Object.keys(input).filter((key) => names.includes(key));
      const email = buildTransactionalEmail({
        ...input,
        ...Object.fromEntries(named.map((key) => [key, hostile])),
      } as TransactionalEmailInput);
      expect(email.html, label).not.toMatch(/<script|<img src=x/i);
      if (named.length === 0) continue;
      expect(email.html, label).toContain(asText);
      expect(email.html, label).toContain("\u{1F680}");
      expect(email.text, label).toContain(hostile);
    }
  });

  it("delivers via Resend when configured and reports HTTP failures cleanly", async () => {
    const okFetch = vi.fn(
      async () => new Response(JSON.stringify({ id: "re_tx_1" }), { status: 200 })
    );
    const res = await sendTransactionalEmail(
      {
        kind: "security_change",
        toEmail: "Sec@Example.COM",
        changeSummary: "API key revoked",
        settingsUrl: "https://cloud.ontologiql.com/settings",
      },
      {
        CLAWQL_EMAIL_DRY_RUN: "0",
        CLAWQL_EMAIL_PROVIDER: "resend",
        CLAWQL_EMAIL_RESEND_API_KEY: "re_live_test",
      },
      { fetchImpl: okFetch as unknown as typeof fetch }
    );
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("resend");
    expect(res.dryRun).toBe(false);
    expect(res.messageId).toBe("re_tx_1");
    expect(res.to).toBe("sec@example.com");

    const failFetch = vi.fn(
      async () => new Response(JSON.stringify({ message: "domain not verified" }), { status: 403 })
    );
    const failed = await sendTransactionalEmail(
      {
        kind: "reset",
        toEmail: "user@example.com",
        resetUrl: "https://cloud.ontologiql.com/auth/reset",
      },
      {
        CLAWQL_EMAIL_DRY_RUN: "0",
        CLAWQL_EMAIL_PROVIDER: "resend",
        CLAWQL_EMAIL_RESEND_API_KEY: "re_live_test",
      },
      { fetchImpl: failFetch as unknown as typeof fetch }
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("resend HTTP 403");
  });

  it("works through TransactionalEmailService Effect layer and aligns team invite sender", async () => {
    const built = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* TransactionalEmailService;
        return yield* svc.build({
          kind: "verify",
          toEmail: "New@Example.COM",
          verifyUrl: "https://cloud.ontologiql.com/auth/callback?token_hash=1",
        });
      }).pipe(Effect.provide(transactionalEmailLiveLayer({})))
    );
    expect(built.from).toBe("Ontologiql <noreply@ontologiql.com>");
    expect(built.to).toBe("new@example.com");

    const team = buildTeamInviteEmail(
      {
        toEmail: "New@Example.COM",
        acceptUrl: "https://cloud.ontologiql.com/invite?token=t1",
        orgId: "org_1",
      },
      {}
    );
    expect(team.from).toBe("Ontologiql <noreply@ontologiql.com>");
    expect(team.to).toBe("new@example.com");
  });
});

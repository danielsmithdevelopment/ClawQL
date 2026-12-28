# Ontologiql Transactional Email DNS Records (`ontologiql.com`)

**Owner:** Daniel Smith (Pragmatic Vectors LLC)
**Provider:** Resend (`https://api.resend.com/emails`) — already implemented in `packages/clawql-payments/src/credits/invite-email.ts`, `team-invite-email.ts`, and `transactional-email.ts`.
**Default sender:** `Ontologiql <noreply@ontologiql.com>` (also used as Supabase Auth custom SMTP sender so verify, magic-link, and password-reset emails come from `ontologiql.com`).

---

## 1. Domain setup in Resend

1. In the Resend dashboard, add domain **`ontologiql.com`** (region: `us-east-1` or nearest production region).
2. Resend generates the exact DKIM public key (`resend._domainkey.ontologiql.com`) and bounce-return SPF/MX records for `send.ontologiql.com`.
3. Add every record below to the `ontologiql.com` DNS zone (Cloudflare DNS: set **Proxy status = DNS only / grey cloud** for all email records).

---

## 2. Required DNS records

### A. SPF (Envelope Return-Path & Root Domain)

Resend uses `send.ontologiql.com` as the `Return-Path` (MAIL FROM) domain so SPF aligns with `ontologiql.com` under relaxed DMARC alignment.

| Type  | Host / Name            | Value                                   | Priority | TTL             | Purpose                                                                                                                                            |
| ----- | ---------------------- | --------------------------------------- | -------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MX`  | `send.ontologiql.com`  | `feedback-smtp.us-east-1.amazonses.com` | `10`     | `Auto` / `3600` | Resend bounce & complaint return-path (replace region if Resend assigns `eu-west-1` / `ap-northeast-1`)                                            |
| `TXT` | `send.ontologiql.com`  | `v=spf1 include:amazonses.com ~all`     | —        | `Auto` / `3600` | Authorizes Resend / Amazon SES to send on behalf of `send.ontologiql.com`                                                                          |
| `TXT` | `ontologiql.com` (`@`) | `v=spf1 include:amazonses.com ~all`     | —        | `Auto` / `3600` | Root domain SPF (merge any Google Workspace `include:_spf.google.com` into this **single** TXT record — never publish two `v=spf1` records on `@`) |

> **Important:** DNS permits at most **one** `v=spf1` TXT record per hostname. If `ontologiql.com` also uses Google Workspace or another corporate inbox provider, combine them into one record:
> `v=spf1 include:_spf.google.com include:amazonses.com ~all`

### B. DKIM (Cryptographic Signature)

Resend signs every outbound message with a 2048-bit RSA DKIM key at `resend._domainkey.ontologiql.com`.

| Type  | Host / Name                        | Value                                  | TTL             | Purpose                                                       |
| ----- | ---------------------------------- | -------------------------------------- | --------------- | ------------------------------------------------------------- |
| `TXT` | `resend._domainkey.ontologiql.com` | `p=<PUBLIC_KEY_FROM_RESEND_DASHBOARD>` | `Auto` / `3600` | DKIM public key issued when adding `ontologiql.com` in Resend |

> Copy the exact `p=MIGfMA0G...` (or `p=MIIBIjAN...`) value from **Resend → Domains → `ontologiql.com` → DNS Records**. Do not add extra quotes or line breaks.

### C. DMARC (Policy & Aggregate Reporting)

Publish DMARC at `_dmarc.ontologiql.com`. Start in monitoring mode (`p=none`) for 7–14 days while verifying aggregate reports, then tighten to `p=quarantine`, and finally `p=reject`.

**Phase 1 — Launch verification (days 1–14):**

| Type  | Host / Name             | Value                                                                         | TTL    |
| ----- | ----------------------- | ----------------------------------------------------------------------------- | ------ |
| `TXT` | `_dmarc.ontologiql.com` | `v=DMARC1; p=none; rua=mailto:dmarc@ontologiql.com; adkim=r; aspf=r; pct=100` | `3600` |

**Phase 2 — Quarantine (after 7–14 days of clean aggregate reports):**

| Type  | Host / Name             | Value                                                                               | TTL    |
| ----- | ----------------------- | ----------------------------------------------------------------------------------- | ------ |
| `TXT` | `_dmarc.ontologiql.com` | `v=DMARC1; p=quarantine; rua=mailto:dmarc@ontologiql.com; adkim=r; aspf=r; pct=100` | `3600` |

**Phase 3 — Strict enforcement (steady-state production):**

| Type  | Host / Name             | Value                                                                           | TTL    |
| ----- | ----------------------- | ------------------------------------------------------------------------------- | ------ |
| `TXT` | `_dmarc.ontologiql.com` | `v=DMARC1; p=reject; rua=mailto:dmarc@ontologiql.com; adkim=r; aspf=r; pct=100` | `3600` |

---

## 3. Supabase Auth Custom SMTP (for Verify, Magic Link & Password Reset)

Supabase Auth sends account verification, magic-link, and password-reset messages directly. Configure **Supabase Dashboard → Project Settings → Auth → SMTP Settings** to send via Resend so all auth emails share `ontologiql.com` SPF/DKIM/DMARC alignment:

| Setting            | Value                                               |
| ------------------ | --------------------------------------------------- |
| Enable Custom SMTP | `On`                                                |
| Sender email       | `noreply@ontologiql.com`                            |
| Sender name        | `Ontologiql`                                        |
| Host               | `smtp.resend.com`                                   |
| Port               | `465` (SSL) or `587` (STARTTLS)                     |
| Username           | `resend`                                            |
| Password           | Resend API key (`re_...`, stored in secret manager) |

---

## 4. Production Runtime Environment Variables (Console & Payments)

```bash
CLAWQL_EMAIL_DRY_RUN=0
CLAWQL_EMAIL_PROVIDER=resend
CLAWQL_EMAIL_RESEND_API_KEY="re_..."
CLAWQL_EMAIL_FROM="Ontologiql <noreply@ontologiql.com>"

# Team invites share the same Resend key automatically when CLAWQL_EMAIL_* is set,
# or can be configured explicitly:
CLAWQL_TEAM_INVITE_EMAIL=1
CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN=0
CLAWQL_TEAM_INVITE_EMAIL_PROVIDER=resend
CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY="re_..."
CLAWQL_TEAM_INVITE_EMAIL_FROM="Ontologiql <noreply@ontologiql.com>"
```

---

## 5. Verification Commands

Run these after DNS propagation (typically 5–30 minutes):

```bash
dig +short TXT ontologiql.com
dig +short TXT send.ontologiql.com
dig +short MX send.ontologiql.com
dig +short TXT resend._domainkey.ontologiql.com
dig +short TXT _dmarc.ontologiql.com
```

Confirm:

1. Resend dashboard shows **`Verified`** for `ontologiql.com` (SPF + DKIM green).
2. Sending a test team invite and password reset email lands in inbox (not spam) with `SPF: PASS`, `DKIM: PASS`, and `DMARC: PASS` in the message headers (`Authentication-Results`).
3. Both plain-text (`text/plain`) and HTML (`text/html`) MIME parts are present and readable.

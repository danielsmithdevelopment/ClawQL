/**
 * Tokens whose signature was checked and that have expired.
 *
 * They always get 401, so nothing limits them, and checking a signature is the expensive
 * part. An expired token cannot become valid again, so once a minute is enough.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AuthEvent, AuthFailureReport } from "clawql-auth/gateway";

const REMEMBER_MS = 60_000;
const MAX_TOKENS = 1_000;

type ExpiredToken = {
  readonly error: string;
  readonly events: readonly AuthEvent[];
  readonly until: number;
};

/** Another key in the same request may be valid, so such a request is always checked. */
function onlyToken({ headers }: IncomingMessage): string | undefined {
  if (headers["x-api-key"] || headers["x-clawql-api-key"]) return undefined;
  return headers.authorization;
}

export class ExpiredTokens {
  private readonly tokens = new Map<string, ExpiredToken>();

  find(req: IncomingMessage): { error: string; report: AuthFailureReport } | undefined {
    const token = onlyToken(req);
    if (!token || this.tokens.size === 0) return undefined;
    const known = this.tokens.get(hashOf(token));
    if (!known || Date.now() >= known.until) return undefined;
    const timestamp = new Date().toISOString();
    const events = known.events.map((event) => ({ ...event, timestamp }));
    return { error: known.error, report: { events, genuine: true, expired: true } };
  }

  remember(req: IncomingMessage, error: string, report: AuthFailureReport): void {
    const token = onlyToken(req);
    if (!token) return;
    const key = hashOf(token);
    this.tokens.delete(key);
    if (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(key, { error, events: [...report.events], until: Date.now() + REMEMBER_MS });
  }
}

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("base64");
}

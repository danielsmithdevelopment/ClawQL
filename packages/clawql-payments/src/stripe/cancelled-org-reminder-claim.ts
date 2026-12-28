/**
 * Durable reminder claim so only one console copy sends a cancelled-org email.
 * A second process that sees a live or completed claim skips the send.
 */
import { Effect } from "effect";
import { updateJsonObject } from "clawql-core";
import { join } from "node:path";
import { resolvePaymentsDir } from "../config/paths.js";

const CLAIM_STALE_SECONDS = 10 * 60;

type ReminderClaim = {
  readonly claimedAtUnix: number;
  readonly pid: number;
  readonly sent: boolean;
};

type ReminderClaimFile = {
  version: 1;
  claims: Record<string, ReminderClaim>;
};

export function cancelledOrgReminderClaimPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "cancelled-org-reminder-claims.json");
}

export function cancelledOrgReminderClaimKey(
  orgId: string,
  readOnlySinceUnix: number,
  day: number
): string {
  return `${orgId.trim().toLowerCase()}:${readOnlySinceUnix}:${day}`;
}

function emptyFile(): ReminderClaimFile {
  return { version: 1, claims: {} };
}

function parseClaimFile(parsed: Record<string, unknown> | null): ReminderClaimFile {
  if (!parsed || parsed.version !== 1) return emptyFile();
  const claims =
    parsed.claims && typeof parsed.claims === "object" && !Array.isArray(parsed.claims)
      ? { ...(parsed.claims as Record<string, ReminderClaim>) }
      : {};
  return { version: 1, claims };
}

function claimIsLive(claim: ReminderClaim | undefined, nowUnix: number): boolean {
  if (!claim) return false;
  if (claim.sent) return true;
  return nowUnix - claim.claimedAtUnix < CLAIM_STALE_SECONDS;
}

export const claimCancelledOrgReminderEffect = (input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly nowUnix: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.tryPromise({
    try: () => claimCancelledOrgReminder(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export async function claimCancelledOrgReminder(input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly nowUnix: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const path = cancelledOrgReminderClaimPath(env);
  const key = cancelledOrgReminderClaimKey(input.orgId, input.readOnlySinceUnix, input.day);
  let claimed = false;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseClaimFile(current);
      if (claimIsLive(file.claims[key], input.nowUnix)) {
        claimed = false;
        return file as unknown as Record<string, unknown>;
      }
      file.claims[key] = {
        claimedAtUnix: input.nowUnix,
        pid: process.pid,
        sent: false,
      };
      claimed = true;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return claimed;
}

export const markCancelledOrgReminderSentEffect = (input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly nowUnix: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () => markCancelledOrgReminderSent(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export async function markCancelledOrgReminderSent(input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly nowUnix: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const path = cancelledOrgReminderClaimPath(env);
  const key = cancelledOrgReminderClaimKey(input.orgId, input.readOnlySinceUnix, input.day);
  await updateJsonObject(
    path,
    (current) => {
      const file = parseClaimFile(current);
      file.claims[key] = {
        claimedAtUnix: file.claims[key]?.claimedAtUnix ?? input.nowUnix,
        pid: process.pid,
        sent: true,
      };
      return file as unknown as Record<string, unknown>;
    },
    env
  );
}

export const releaseCancelledOrgReminderClaimEffect = (input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () => releaseCancelledOrgReminderClaim(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export async function releaseCancelledOrgReminderClaim(input: {
  readonly orgId: string;
  readonly readOnlySinceUnix: number;
  readonly day: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const path = cancelledOrgReminderClaimPath(env);
  const key = cancelledOrgReminderClaimKey(input.orgId, input.readOnlySinceUnix, input.day);
  await updateJsonObject(
    path,
    (current) => {
      const file = parseClaimFile(current);
      const existing = file.claims[key];
      if (!existing || existing.sent) return file as unknown as Record<string, unknown>;
      delete file.claims[key];
      return file as unknown as Record<string, unknown>;
    },
    env
  );
}

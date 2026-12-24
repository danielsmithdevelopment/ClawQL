/**
 * Durable reminder claim so only one console copy sends a cancelled-org email.
 * A second process that sees a live or completed claim skips the send.
 */
import { Effect } from "effect";
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { join } from "node:path";
import { resolvePaymentsDir } from "../config/paths.js";
import { withPaymentsJsonFileLock } from "./payments-json-file-lock.js";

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

async function loadFile(env: NodeJS.ProcessEnv): Promise<ReminderClaimFile> {
  const parsed = await readJsonObjectFile(cancelledOrgReminderClaimPath(env));
  if (!parsed || parsed.version !== 1) return emptyFile();
  const claims =
    parsed.claims && typeof parsed.claims === "object" && !Array.isArray(parsed.claims)
      ? (parsed.claims as Record<string, ReminderClaim>)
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
  return withPaymentsJsonFileLock(path, async () => {
    const file = await loadFile(env);
    if (claimIsLive(file.claims[key], input.nowUnix)) return false;
    file.claims[key] = {
      claimedAtUnix: input.nowUnix,
      pid: process.pid,
      sent: false,
    };
    await writeJsonObjectFileAtomic(path, file, { mode: 0o600 });
    return true;
  });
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
  await withPaymentsJsonFileLock(path, async () => {
    const file = await loadFile(env);
    file.claims[key] = {
      claimedAtUnix: file.claims[key]?.claimedAtUnix ?? input.nowUnix,
      pid: process.pid,
      sent: true,
    };
    await writeJsonObjectFileAtomic(path, file, { mode: 0o600 });
  });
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
  await withPaymentsJsonFileLock(path, async () => {
    const file = await loadFile(env);
    const current = file.claims[key];
    if (!current || current.sent) return;
    delete file.claims[key];
    await writeJsonObjectFileAtomic(path, file, { mode: 0o600 });
  });
}

/**
 * Org team invites — hashed single-use tokens, ≤7 day expiry, email-bound accept.
 *
 * Cleartext tokens are returned once for email / accept URLs and never persisted.
 * Seat checks count active members + pending invites against plan / seatLimit.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";
import { isDisposableEmailDomain, normalizeEmailIdentity } from "clawql-auth";
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import { resolveOrgTeamInvitesPath } from "../config/paths.js";
import {
  assertEmailMatchesOrgDomains,
  assertOrgSeatAvailable,
  countActiveSeats,
  getOrgEffect,
  inviteOrgMemberEffect,
  resolveOrgSeatLimit,
  type OrgMemberRole,
  type OrgRecord,
  type OrgRoleId,
} from "./org.js";

export const TEAM_INVITE_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_TEAM_INVITE_MAX_PENDING = 25;
export const DEFAULT_TEAM_INVITE_UNLIMITED_MAX_PENDING = 500;
export const DEFAULT_TEAM_INVITE_ORG_MAX_PER_HOUR = 50;

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Derive max pending invites from the organization's plan seat limit so large
 * teams (50/100+ seats) are never artificially blocked by a hardcoded 25 cap,
 * while explicit `CLAWQL_TEAM_INVITE_MAX_PENDING` overrides still apply.
 */
export function teamInviteMaxPending(
  env: NodeJS.ProcessEnv = process.env,
  planSeatLimit?: number
): number {
  if (env.CLAWQL_TEAM_INVITE_MAX_PENDING?.trim()) {
    return parsePositiveLimit(env.CLAWQL_TEAM_INVITE_MAX_PENDING, DEFAULT_TEAM_INVITE_MAX_PENDING);
  }
  if (planSeatLimit !== undefined) {
    if (!Number.isFinite(planSeatLimit)) {
      return DEFAULT_TEAM_INVITE_UNLIMITED_MAX_PENDING;
    }
    return Math.max(DEFAULT_TEAM_INVITE_MAX_PENDING, Math.floor(planSeatLimit));
  }
  return DEFAULT_TEAM_INVITE_MAX_PENDING;
}

export function teamInviteOrgMaxPerHour(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveLimit(
    env.CLAWQL_TEAM_INVITE_ORG_MAX_PER_HOUR,
    DEFAULT_TEAM_INVITE_ORG_MAX_PER_HOUR
  );
}

function countRecentOrgInvites(
  file: TeamInvitesFile,
  orgId: string,
  nowMs: number,
  windowMs = 60 * 60 * 1000
): number {
  const key = orgId.trim().toLowerCase();
  const cutoff = nowMs - windowMs;
  let n = 0;
  for (const inv of Object.values(file.invites)) {
    if (inv.orgId !== key) continue;
    const createdMs = Date.parse(inv.createdAt);
    if (Number.isFinite(createdMs) && createdMs > cutoff) n += 1;
  }
  return n;
}

export type TeamInviteStatus = "pending" | "accepted" | "revoked" | "expired";

export type OrgTeamInvite = {
  readonly inviteId: string;
  readonly orgId: string;
  readonly email: string;
  /** SHA-256 hex of the cleartext token — never store cleartext. */
  readonly tokenHash: string;
  readonly orgRole: OrgMemberRole;
  readonly allocationRoleId: OrgRoleId;
  readonly displayName?: string;
  readonly invitedByTenantId: string;
  readonly invitedByEmail?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  status: TeamInviteStatus;
  acceptedAt?: string;
  acceptedByTenantId?: string;
  revokedAt?: string;
  revokedByTenantId?: string;
};

type TeamInvitesFile = {
  version: 1;
  invites: Record<string, OrgTeamInvite>;
};

function emptyFile(): TeamInvitesFile {
  return { version: 1, invites: {} };
}

export function hashTeamInviteToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function teamInviteTokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function normalizeTeamInviteEmail(
  email: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return normalizeEmailIdentity(email.trim(), { env });
}

const ROLE_RANK: Record<OrgMemberRole, number> = {
  member: 0,
  manager: 1,
  billing_admin: 2,
};

export function orgMemberRoleRank(role: OrgMemberRole): number {
  return ROLE_RANK[role] ?? 0;
}

export function parseOrgMemberRole(raw: string | undefined): OrgMemberRole {
  const n = (raw ?? "member").trim().toLowerCase().replace(/\s+/g, "_");
  if (
    n === "billing_admin" ||
    n === "billing-admin" ||
    n === "owner" ||
    n === "org_admin" ||
    n === "orgadmin"
  ) {
    return "billing_admin";
  }
  if (n === "manager") return "manager";
  if (n === "admin") return "manager";
  if (n === "member" || n === "viewer" || n === "intern") return "member";
  // Console labels
  if (n.includes("billing") && n.includes("admin")) return "billing_admin";
  if (n.includes("owner") || n === "org_admin" || n.includes("org_admin")) return "billing_admin";
  if (n.includes("manager")) return "manager";
  if (n.includes("admin") && !n.includes("billing")) return "manager";
  return "member";
}

export function assertInviteRoleWithinCeiling(
  inviterRole: OrgMemberRole,
  invitedRole: OrgMemberRole
): void {
  if (orgMemberRoleRank(invitedRole) > orgMemberRoleRank(inviterRole)) {
    throw new Error(
      `Invited role (${invitedRole}) cannot be higher than inviter role (${inviterRole})`
    );
  }
}

export function teamInviteTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_TEAM_INVITE_TTL_MS?.trim() || env.CLAWQL_TEAM_INVITE_TTL_SEC?.trim();
  if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) {
    const asMs = env.CLAWQL_TEAM_INVITE_TTL_MS?.trim() ? Number(raw) : Number(raw) * 1000;
    return Math.min(TEAM_INVITE_MAX_TTL_MS, Math.max(60_000, Math.floor(asMs)));
  }
  return TEAM_INVITE_MAX_TTL_MS;
}

function newInviteId(): string {
  return `inv_${randomBytes(12).toString("hex")}`;
}

function newCleartextToken(): string {
  return randomBytes(32).toString("base64url");
}

function parseInvitesFile(parsed: Record<string, unknown> | null, path: string): TeamInvitesFile {
  if (!parsed) return emptyFile();
  if (!parsed.invites || typeof parsed.invites !== "object" || Array.isArray(parsed.invites)) {
    throw new Error(`corrupt org-team-invites store (expected invites object): ${path}`);
  }
  const cloned: Record<string, OrgTeamInvite> = {};
  for (const [id, row] of Object.entries(parsed.invites as TeamInvitesFile["invites"])) {
    cloned[id] = { ...row };
  }
  return { version: 1, invites: cloned };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<TeamInvitesFile> {
  const path = resolveOrgTeamInvitesPath(env);
  return parseInvitesFile(await readJsonObjectFile(path, env), path);
}

async function mutateInvitesFile<T>(
  env: NodeJS.ProcessEnv,
  change: (file: TeamInvitesFile) => T | Promise<T>
): Promise<T> {
  const path = resolveOrgTeamInvitesPath(env);
  let result!: T;
  await updateJsonObject(
    path,
    async (current) => {
      const file = parseInvitesFile(current, path);
      result = await change(file);
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}

/**
 * In-process mutex keyed by invite-store path so concurrent create/accept/revoke
 * cannot clobber the JSON file. Callers **must re-read** inside the critical section.
 */
const inviteStoreGates = new Map<string, Promise<unknown>>();

export async function withOrgTeamInviteStoreLock<A>(
  env: NodeJS.ProcessEnv,
  fn: () => Promise<A>
): Promise<A> {
  const key = resolveOrgTeamInvitesPath(env);
  const prev = inviteStoreGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  inviteStoreGates.set(
    key,
    chained.catch(() => undefined)
  );
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (inviteStoreGates.get(key) === chained) inviteStoreGates.delete(key);
  }
}

/** True when request Host / acceptBaseUrl may be used as a local-dev convenience. */
export function isTeamInviteDevEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() !== "production";
}

/**
 * Accept-link origin: **only** `CLAWQL_CONSOLE_ORIGIN` outside development.
 * Request Host / `acceptBaseUrl` are ignored in production (anti-phishing).
 * Missing configured origin fails closed outside development.
 */
export function resolveTeamInviteAcceptOrigin(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly acceptBaseUrl?: string }
): string {
  const configured = env.CLAWQL_CONSOLE_ORIGIN?.trim();
  if (configured) return configured.replace(/\/$/, "");

  if (isTeamInviteDevEnv(env)) {
    const fromArg = opts?.acceptBaseUrl?.trim();
    if (fromArg) return fromArg.replace(/\/$/, "");
    throw new Error(
      "CLAWQL_CONSOLE_ORIGIN required (or acceptBaseUrl in non-production development)"
    );
  }
  throw new Error("CLAWQL_CONSOLE_ORIGIN required");
}

function touchExpired(invite: OrgTeamInvite, nowMs = Date.now()): OrgTeamInvite {
  if (invite.status !== "pending") return invite;
  if (Date.parse(invite.expiresAt) > nowMs) return invite;
  invite.status = "expired";
  return invite;
}

export function publicTeamInvite(
  invite: OrgTeamInvite
): Omit<OrgTeamInvite, "tokenHash"> & { readonly invitePending: boolean } {
  const { tokenHash: _, ...rest } = invite;
  return {
    ...rest,
    invitePending: invite.status === "pending" && Date.parse(invite.expiresAt) > Date.now(),
  };
}

function actorIds(actor: {
  readonly userId: string;
  readonly userIds?: readonly string[];
}): string[] {
  const ids = new Set<string>();
  const primary = actor.userId.trim();
  if (primary) ids.add(primary);
  for (const raw of actor.userIds ?? []) {
    const id = raw.trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

export function isOrgBillingAdmin(
  org: OrgRecord,
  actor: { readonly userId: string; readonly userIds?: readonly string[]; readonly email?: string }
): boolean {
  const ids = actorIds(actor);
  if (ids.some((id) => org.billingAdminTenantIds.includes(id))) return true;
  return org.members.some(
    (m) => m.status === "active" && m.orgRole === "billing_admin" && ids.includes(m.memberTenantId)
  );
}

export function resolveActorOrgRole(
  org: OrgRecord,
  actor: { readonly userId: string; readonly userIds?: readonly string[]; readonly email?: string }
): OrgMemberRole | undefined {
  const ids = actorIds(actor);
  return org.members.find((m) => ids.includes(m.memberTenantId) && m.status === "active")?.orgRole;
}

/**
 * Stable ids for a stored actor: the id itself, plus the ClawQL user and linked
 * Supabase subject when the identity store knows that actor.
 */
export async function stableActorIds(
  actorTenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  const id = actorTenantId.trim();
  if (!id) return [];
  const ids = new Set<string>([id]);
  try {
    const { IdentityStoreService, identityStoreLiveLayer } = await import("clawql-auth");
    const { Effect } = await import("effect");
    const user = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* IdentityStoreService;
        const byUser = yield* store.getByUserId(id);
        if (byUser) return byUser;
        return yield* store.getByLinkedIdentity("supabase", id);
      }).pipe(Effect.provide(identityStoreLiveLayer(env)))
    );
    if (user) {
      ids.add(user.userId);
      for (const identity of user.identities) {
        if (identity.subject.trim()) ids.add(identity.subject.trim());
      }
    }
  } catch {
    // Identity store unavailable: match the supplied id only.
  }
  return [...ids];
}

function countPendingInvites(file: TeamInvitesFile, orgId: string, nowMs: number): number {
  const key = orgId.trim().toLowerCase();
  let n = 0;
  for (const inv of Object.values(file.invites)) {
    if (inv.orgId !== key) continue;
    touchExpired(inv, nowMs);
    if (inv.status === "pending") n += 1;
  }
  return n;
}

export type CreateTeamInviteInput = {
  readonly orgId: string;
  readonly email: string;
  readonly actorTenantId: string;
  readonly actorTenantIds?: readonly string[];
  readonly actorEmail?: string;
  readonly orgRole?: OrgMemberRole | string;
  readonly allocationRoleId?: string;
  readonly displayName?: string;
  /** Override accept URL origin (console). */
  readonly acceptBaseUrl?: string;
};

export type CreateTeamInviteResult = {
  readonly invite: ReturnType<typeof publicTeamInvite>;
  /** Cleartext — return once for email; never persist. */
  readonly token: string;
  readonly acceptUrl: string;
};

function buildAcceptUrl(
  token: string,
  inviteId: string,
  env: NodeJS.ProcessEnv,
  acceptBaseUrl?: string
): string {
  const base = resolveTeamInviteAcceptOrigin(env, { acceptBaseUrl });
  const q = new URLSearchParams({ token, invite_id: inviteId });
  return `${base}/invite?${q.toString()}`;
}

async function createTeamInviteImpl(
  input: CreateTeamInviteInput,
  env: NodeJS.ProcessEnv
): Promise<CreateTeamInviteResult> {
  const orgId = input.orgId.trim().toLowerCase();
  const email = normalizeTeamInviteEmail(input.email, env);
  if (!email.includes("@")) throw new Error("valid email required");
  if (isDisposableEmailDomain(email, env)) {
    throw new Error(
      "disposable_email_blocked: Disposable or throwaway email addresses cannot be invited."
    );
  }

  // Resolve origin before the lock so production fails closed early (no Host phishing).
  resolveTeamInviteAcceptOrigin(env, { acceptBaseUrl: input.acceptBaseUrl });

  const org = await Effect.runPromise(getOrgEffect(orgId, env));
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);

  const actor = {
    userId: input.actorTenantId.trim(),
    userIds: input.actorTenantIds,
    email: input.actorEmail,
  };
  if (!isOrgBillingAdmin(org, actor)) {
    throw new Error("not_billing_admin");
  }

  const inviterRole = resolveActorOrgRole(org, actor) ?? "billing_admin";
  const invitedRole = parseOrgMemberRole(
    typeof input.orgRole === "string" ? input.orgRole : undefined
  );
  assertInviteRoleWithinCeiling(inviterRole, invitedRole);
  assertEmailMatchesOrgDomains(org, email);

  if (org.members.some((m) => m.email === email && m.status === "active")) {
    throw new Error("already_member");
  }

  return withOrgTeamInviteStoreLock(env, async () => {
    const nowMs = Date.now();
    const orgFresh = await Effect.runPromise(getOrgEffect(orgId, env));
    if (!orgFresh) throw new Error(`Unknown org: ${input.orgId}`);

    return mutateInvitesFile(env, (file) => {
      // Seat budget: active members + pending invites, plus plan-derived cap & hourly spam guard.
      const pending = countPendingInvites(file, orgId, nowMs);
      const limit = resolveOrgSeatLimit(orgFresh);
      const maxPending = teamInviteMaxPending(env, limit);
      if (pending >= maxPending) {
        throw new Error(
          `invite_spam_limit: Organization ${orgFresh.orgId} has reached the maximum of ${maxPending} pending invites. Revoke unused invites before sending more.`
        );
      }
      const recentHour = countRecentOrgInvites(file, orgId, nowMs);
      const maxPerHour = teamInviteOrgMaxPerHour(env);
      if (recentHour >= maxPerHour) {
        throw new Error(
          `invite_spam_limit: Organization ${orgFresh.orgId} has sent too many invites in the last hour (${recentHour}/${maxPerHour}). Wait before inviting more people.`
        );
      }
      const used = countActiveSeats(orgFresh) + pending;
      if (Number.isFinite(limit) && used + 1 > limit) {
        throw new Error(
          `Org ${orgFresh.orgId} seat limit reached (${used}/${limit}). Upgrade plan or raise seatLimit.`
        );
      }
      if (pending === 0) assertOrgSeatAvailable(orgFresh);

      for (const inv of Object.values(file.invites)) {
        if (inv.orgId !== orgId) continue;
        touchExpired(inv, nowMs);
        if (inv.status === "pending" && inv.email === email) {
          throw new Error("already_invited");
        }
      }
      if (orgFresh.members.some((m) => m.email === email && m.status === "active")) {
        throw new Error("already_member");
      }

      const token = newCleartextToken();
      const inviteId = newInviteId();
      const ttl = teamInviteTtlMs(env);
      const nowIso = new Date(nowMs).toISOString();
      const invite: OrgTeamInvite = {
        inviteId,
        orgId,
        email,
        tokenHash: hashTeamInviteToken(token),
        orgRole: invitedRole,
        allocationRoleId: ((input.allocationRoleId ?? "employee").trim() ||
          "employee") as OrgRoleId,
        displayName: input.displayName?.trim() || undefined,
        invitedByTenantId: actor.userId,
        invitedByEmail: actor.email ? normalizeTeamInviteEmail(actor.email, env) : undefined,
        createdAt: nowIso,
        expiresAt: new Date(nowMs + ttl).toISOString(),
        status: "pending",
      };
      file.invites[inviteId] = invite;

      return {
        invite: publicTeamInvite(invite),
        token,
        acceptUrl: buildAcceptUrl(token, inviteId, env, input.acceptBaseUrl),
      };
    });
  });
}

export type AcceptTeamInviteInput = {
  readonly token: string;
  readonly acceptorTenantId: string;
  readonly acceptorEmail: string;
  readonly inviteId?: string;
};

export type AcceptTeamInviteResult = {
  readonly invite: ReturnType<typeof publicTeamInvite>;
  readonly org: OrgRecord;
};

async function findPendingByToken(
  file: TeamInvitesFile,
  token: string,
  inviteId: string | undefined,
  nowMs: number
): Promise<OrgTeamInvite | undefined> {
  const hash = hashTeamInviteToken(token.trim());
  if (inviteId?.trim()) {
    const inv = file.invites[inviteId.trim()];
    if (!inv) return undefined;
    touchExpired(inv, nowMs);
    if (!teamInviteTokensEqual(inv.tokenHash, hash)) return undefined;
    return inv;
  }
  for (const inv of Object.values(file.invites)) {
    touchExpired(inv, nowMs);
    if (teamInviteTokensEqual(inv.tokenHash, hash)) return inv;
  }
  return undefined;
}

async function acceptTeamInviteImpl(
  input: AcceptTeamInviteInput,
  env: NodeJS.ProcessEnv
): Promise<AcceptTeamInviteResult> {
  const token = input.token.trim();
  if (!token) throw new Error("token required");
  const acceptorEmail = normalizeTeamInviteEmail(input.acceptorEmail, env);
  if (!acceptorEmail.includes("@")) throw new Error("valid acceptor email required");

  return withOrgTeamInviteStoreLock(env, async () => {
    const nowMs = Date.now();
    // Atomically mark accepted under row lock / file lock so concurrent servers cannot double addMember.
    let expiredErr = false;
    const claimed = await mutateInvitesFile(env, async (file) => {
      expiredErr = false;
      const invite = await findPendingByToken(file, token, input.inviteId, nowMs);
      if (!invite) throw new Error("invite_not_found");
      if (invite.status === "expired") throw new Error("invite_expired");
      if (invite.status === "revoked") throw new Error("invite_revoked");
      if (invite.status === "accepted") throw new Error("invite_already_used");
      if (invite.status !== "pending") throw new Error("invite_not_pending");
      if (Date.parse(invite.expiresAt) <= nowMs) {
        invite.status = "expired";
        expiredErr = true;
        return null;
      }
      if (invite.email !== acceptorEmail) {
        throw new Error("email_mismatch");
      }

      const orgBefore = await Effect.runPromise(getOrgEffect(invite.orgId, env));
      if (!orgBefore) throw new Error(`Unknown org: ${invite.orgId}`);
      assertOrgSeatAvailable(orgBefore);

      invite.status = "accepted";
      invite.acceptedAt = new Date(nowMs).toISOString();
      invite.acceptedByTenantId = input.acceptorTenantId.trim();
      return { ...invite };
    });
    if (expiredErr || !claimed) throw new Error("invite_expired");

    try {
      // Authorize as the original billing-admin inviter. Email is not an actor id.
      const inviterIds = await stableActorIds(claimed.invitedByTenantId, env);
      const org = await Effect.runPromise(
        inviteOrgMemberEffect(
          {
            orgId: claimed.orgId,
            actorTenantId: inviterIds[0] ?? claimed.invitedByTenantId,
            actorEmail: claimed.invitedByEmail,
            email: claimed.email,
            memberTenantId: input.acceptorTenantId.trim(),
            allocationRoleId: claimed.allocationRoleId,
            orgRole: claimed.orgRole,
            displayName: claimed.displayName,
          },
          env
        )
      );
      return { invite: publicTeamInvite(claimed), org };
    } catch (cause) {
      // Roll back accept marker so a retry can succeed if addMember failed.
      await mutateInvitesFile(env, (file) => {
        const current = file.invites[claimed.inviteId];
        if (!current) return;
        current.status = "pending";
        delete current.acceptedAt;
        delete current.acceptedByTenantId;
      });
      throw cause;
    }
  });
}

export type RevokeTeamInviteInput = {
  readonly orgId: string;
  readonly inviteId: string;
  readonly actorTenantId: string;
  readonly actorTenantIds?: readonly string[];
  readonly actorEmail?: string;
};

async function revokeTeamInviteImpl(
  input: RevokeTeamInviteInput,
  env: NodeJS.ProcessEnv
): Promise<ReturnType<typeof publicTeamInvite>> {
  const orgId = input.orgId.trim().toLowerCase();
  const org = await Effect.runPromise(getOrgEffect(orgId, env));
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  if (
    !isOrgBillingAdmin(org, {
      userId: input.actorTenantId,
      userIds: input.actorTenantIds,
      email: input.actorEmail,
    })
  ) {
    throw new Error("not_billing_admin");
  }

  return withOrgTeamInviteStoreLock(env, () =>
    mutateInvitesFile(env, (file) => {
      const invite = file.invites[input.inviteId.trim()];
      if (!invite || invite.orgId !== orgId) throw new Error("invite_not_found");
      touchExpired(invite);
      if (invite.status !== "pending") throw new Error("invite_not_pending");
      invite.status = "revoked";
      invite.revokedAt = new Date().toISOString();
      invite.revokedByTenantId = input.actorTenantId.trim();
      return publicTeamInvite(invite);
    })
  );
}

export type RevokePendingInvitesByInviterInput = {
  readonly orgId: string;
  readonly invitedByTenantId: string;
  /** Actor recorded on revoked invites (defaults to system / invitedBy). */
  readonly revokedByTenantId?: string;
};

/**
 * Revoke all pending invites created by a tenant (e.g. when they lose billing-admin
 * or leave the org). Serialized via updateJsonObject with a fresh re-read.
 */
async function revokePendingInvitesByInviterImpl(
  input: RevokePendingInvitesByInviterInput,
  env: NodeJS.ProcessEnv
): Promise<{ readonly revokedInviteIds: readonly string[] }> {
  const orgId = input.orgId.trim().toLowerCase();
  const invitedBy = input.invitedByTenantId.trim();
  if (!orgId || !invitedBy) return { revokedInviteIds: [] };
  const revokedBy = (input.revokedByTenantId ?? invitedBy).trim() || invitedBy;

  return withOrgTeamInviteStoreLock(env, () =>
    mutateInvitesFile(env, (file) => {
      const nowMs = Date.now();
      const revokedInviteIds: string[] = [];
      const nowIso = new Date(nowMs).toISOString();
      for (const inv of Object.values(file.invites)) {
        if (inv.orgId !== orgId) continue;
        if (inv.invitedByTenantId !== invitedBy) continue;
        touchExpired(inv, nowMs);
        if (inv.status !== "pending") continue;
        inv.status = "revoked";
        inv.revokedAt = nowIso;
        inv.revokedByTenantId = revokedBy;
        revokedInviteIds.push(inv.inviteId);
      }
      return { revokedInviteIds };
    })
  );
}

export type ListTeamInvitesInput = {
  readonly orgId: string;
  readonly status?: TeamInviteStatus | "any";
};

async function listTeamInvitesImpl(
  input: ListTeamInvitesInput,
  env: NodeJS.ProcessEnv
): Promise<ReturnType<typeof publicTeamInvite>[]> {
  const orgId = input.orgId.trim().toLowerCase();
  const nowMs = Date.now();
  const status = input.status ?? "pending";
  let file = await loadFile(env);
  const needsExpiryPersist = Object.values(file.invites).some(
    (inv) => inv.orgId === orgId && inv.status === "pending" && Date.parse(inv.expiresAt) <= nowMs
  );
  if (needsExpiryPersist) {
    file = await withOrgTeamInviteStoreLock(env, () =>
      mutateInvitesFile(env, (latest) => {
        for (const inv of Object.values(latest.invites)) {
          if (inv.orgId !== orgId) continue;
          touchExpired(inv, nowMs);
        }
        return latest;
      })
    );
  }
  const out: ReturnType<typeof publicTeamInvite>[] = [];
  for (const inv of Object.values(file.invites)) {
    if (inv.orgId !== orgId) continue;
    if (status !== "any" && inv.status !== status) continue;
    out.push(publicTeamInvite(inv));
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return out;
}

export async function resetOrgTeamInvitesForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await withOrgTeamInviteStoreLock(env, async () => {
    await writeJsonObjectFileAtomic(resolveOrgTeamInvitesPath(env), emptyFile(), {
      mode: 0o600,
      env,
    });
  });
}

export class TeamInviteError extends Data.TaggedError("TeamInviteError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export function createTeamInviteEffect(
  input: CreateTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreateTeamInviteResult, Error> {
  return Effect.tryPromise({
    try: () => createTeamInviteImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function acceptTeamInviteEffect(
  input: AcceptTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AcceptTeamInviteResult, Error> {
  return Effect.tryPromise({
    try: () => acceptTeamInviteImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function revokeTeamInviteEffect(
  input: RevokeTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ReturnType<typeof publicTeamInvite>, Error> {
  return Effect.tryPromise({
    try: () => revokeTeamInviteImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function listTeamInvitesEffect(
  input: ListTeamInvitesInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ReturnType<typeof publicTeamInvite>[], Error> {
  return Effect.tryPromise({
    try: () => listTeamInvitesImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function revokePendingInvitesByInviterEffect(
  input: RevokePendingInvitesByInviterInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ readonly revokedInviteIds: readonly string[] }, Error> {
  return Effect.tryPromise({
    try: () => revokePendingInvitesByInviterImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façades — prefer Effect exports for callers. */
export async function createTeamInvite(
  input: CreateTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreateTeamInviteResult> {
  return Effect.runPromise(createTeamInviteEffect(input, env));
}

export async function acceptTeamInvite(
  input: AcceptTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<AcceptTeamInviteResult> {
  return Effect.runPromise(acceptTeamInviteEffect(input, env));
}

export async function revokeTeamInvite(
  input: RevokeTeamInviteInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ReturnType<typeof publicTeamInvite>> {
  return Effect.runPromise(revokeTeamInviteEffect(input, env));
}

export async function listTeamInvites(
  input: ListTeamInvitesInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ReturnType<typeof publicTeamInvite>[]> {
  return Effect.runPromise(listTeamInvitesEffect(input, env));
}

export async function revokePendingInvitesByInviter(
  input: RevokePendingInvitesByInviterInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ readonly revokedInviteIds: readonly string[] }> {
  return Effect.runPromise(revokePendingInvitesByInviterEffect(input, env));
}

export class OrgTeamInviteService extends Context.Service<
  OrgTeamInviteService,
  {
    readonly create: (
      input: CreateTeamInviteInput
    ) => Effect.Effect<CreateTeamInviteResult, TeamInviteError>;
    readonly accept: (
      input: AcceptTeamInviteInput
    ) => Effect.Effect<AcceptTeamInviteResult, TeamInviteError>;
    readonly revoke: (
      input: RevokeTeamInviteInput
    ) => Effect.Effect<ReturnType<typeof publicTeamInvite>, TeamInviteError>;
    readonly list: (
      input: ListTeamInvitesInput
    ) => Effect.Effect<ReturnType<typeof publicTeamInvite>[], TeamInviteError>;
  }
>()("clawql/OrgTeamInviteService") {}

export function orgTeamInviteLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<OrgTeamInviteService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof TeamInviteError
          ? cause
          : new TeamInviteError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    OrgTeamInviteService,
    OrgTeamInviteService.of({
      create: (input) =>
        run("Failed to create team invite", () => createTeamInviteImpl(input, env)),
      accept: (input) =>
        run("Failed to accept team invite", () => acceptTeamInviteImpl(input, env)),
      revoke: (input) =>
        run("Failed to revoke team invite", () => revokeTeamInviteImpl(input, env)),
      list: (input) => run("Failed to list team invites", () => listTeamInvitesImpl(input, env)),
    })
  );
}

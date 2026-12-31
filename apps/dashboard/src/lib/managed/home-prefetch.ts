"use client";

import {
  fetchManagedAudit,
  fetchManagedGateway,
  fetchManagedOnboardingChecklist,
  fetchManagedReview,
  fetchManagedUsage,
  type ManagedAuditApiChain,
} from "@/lib/managed/client";
import type { OnboardingChecklistState } from "@/lib/managed/live/onboarding-checklist";

const PREFETCH_TTL_MS = 30_000;
const HANDOFF_WAIT_MS = 2_000;

const UNVERIFIED_CHAIN: ManagedAuditApiChain = {
  status: "unverified",
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: "Chain verification has not run yet.",
};

export type ManagedHomeBundle = {
  review: Awaited<ReturnType<typeof fetchManagedReview>>;
  usage: Awaited<ReturnType<typeof fetchManagedUsage>> | null;
  audit: Awaited<ReturnType<typeof fetchManagedAudit>>;
  gateway: Awaited<ReturnType<typeof fetchManagedGateway>> | null;
  onboarding?: OnboardingChecklistState | null;
};

let inflight: Promise<ManagedHomeBundle> | null = null;
let resolved: ManagedHomeBundle | null = null;
let startedAt = 0;
let shownOnHome = false;

export function isManagedHomePath(path: string): boolean {
  const pathname = path.split("?")[0]?.split("#")[0] || "/";
  return pathname === "/";
}

export function loadManagedHome(): Promise<ManagedHomeBundle> {
  return Promise.all([
    fetchManagedReview().catch(() => ({
      items: [],
      policies: [],
      source: "live" as const,
    })),
    fetchManagedUsage().catch(() => null),
    fetchManagedAudit().catch(() => ({
      entries: [],
      incident: null,
      chain: UNVERIFIED_CHAIN,
      source: "live" as const,
    })),
    fetchManagedGateway().catch(() => null),
    fetchManagedOnboardingChecklist()
      .then((res) => res.checklist)
      .catch(() => null),
  ]).then(([review, usage, audit, gateway, onboarding]) => ({
    review,
    usage,
    audit,
    gateway,
    onboarding,
  }));
}

export function prefetchManagedHome(): Promise<ManagedHomeBundle> {
  if (inflight && !shownOnHome && Date.now() - startedAt < PREFETCH_TTL_MS) return inflight;
  startedAt = Date.now();
  resolved = null;
  shownOnHome = false;
  inflight = loadManagedHome().then((bundle) => {
    resolved = bundle;
    return bundle;
  });
  return inflight;
}

/** Sign-in data ready for Home's first paint. Null once Home has used it. */
export function readResolvedManagedHome(): ManagedHomeBundle | null {
  if (shownOnHome || !resolved || Date.now() - startedAt >= PREFETCH_TTL_MS) return null;
  return resolved;
}

/**
 * Hand the sign-in data to Home, once. Later visits load again, so a first-run step the
 * person just finished shows as done.
 */
export function takeManagedHomePrefetch(): Promise<ManagedHomeBundle> | null {
  const pending = shownOnHome ? null : peekManagedHomePrefetch();
  shownOnHome = true;
  return pending;
}

export function peekManagedHomePrefetch(): Promise<ManagedHomeBundle> | null {
  if (!inflight || Date.now() - startedAt >= PREFETCH_TTL_MS) return null;
  return inflight;
}

export async function waitForManagedHomePrefetch(timeoutMs = HANDOFF_WAIT_MS): Promise<void> {
  const pending = peekManagedHomePrefetch();
  if (!pending) return;
  await Promise.race([
    pending.then(() => undefined).catch(() => undefined),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, timeoutMs);
    }),
  ]);
}

export function resetManagedHomePrefetchForTests(): void {
  inflight = null;
  resolved = null;
  startedAt = 0;
  shownOnHome = false;
}

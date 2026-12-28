import { readCustomSourcesFileEffect, type CustomSourceEntry } from "clawql-api";
import { getPendingSourcesDir, readPendingSourceEffect } from "clawql-api/sources";
import { Effect } from "effect";
import { readdir } from "node:fs/promises";

import { CONNECTIONS, type ConnectionAccount, type ConnectionItem } from "@/lib/managed/fixtures";
import { readManagedDataSource, resolveWithFallbackEffect } from "@/lib/managed/data-source";
import {
  listConnectionAccountsEffect,
  listEnabledConnectionProvidersEffect,
  type ConnectionAccountRecord,
} from "@/lib/managed/live/connection-accounts";
import { findConnectionCatalogEntry } from "@/lib/managed/live/connection-catalog";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";

function relativeTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso;
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr} hr ago`;
  return `${Math.round(hr / 24)} days ago`;
}

function kindOps(kind: CustomSourceEntry["kind"]): ConnectionItem["ops"] {
  // Spec-derived counts land when we load ops per source; kind defaults keep the UI useful.
  if (kind === "openapi" || kind === "discovery") {
    return { readsAllowed: 100, writesMandate: 40, deletesBlocked: 8 };
  }
  if (kind === "mcp" || kind === "webmcp") {
    return { readsAllowed: 40, writesMandate: 20, deletesBlocked: 2 };
  }
  if (kind === "graphql" || kind === "grpc") {
    return { readsAllowed: 60, writesMandate: 25, deletesBlocked: 4 };
  }
  return { readsAllowed: 10, writesMandate: 5, deletesBlocked: 0 };
}

function mapAccountRecord(account: ConnectionAccountRecord): ConnectionAccount {
  const needsAttention = account.status === "needs-attention";
  const needsSignin = account.status === "needs-signin";
  return {
    id: account.id,
    handle: account.handle,
    ownership: account.ownership,
    ownershipLabel: account.ownership === "personal" ? "Personal" : "Organization",
    detail: account.upstreamRejectedAt
      ? `Rejected by ${findConnectionCatalogEntry(account.providerId)?.name ?? account.providerId} · ends in …${account.lastFour}`
      : needsAttention
      ? `Needs attention · ends in …${account.lastFour}`
      : needsSignin
        ? `Needs sign-in · ends in …${account.lastFour}`
        : `Connected · ends in …${account.lastFour}`,
    action: needsSignin || needsAttention ? "reconnect" : "manage",
    alert: needsSignin || needsAttention || undefined,
  };
}

function mapRegistryProviderToConnection(
  providerId: string,
  accounts: readonly ConnectionAccountRecord[],
): ConnectionItem {
  const catalog = findConnectionCatalogEntry(providerId);
  const providerAccounts = accounts.filter((a) => a.providerId === providerId);
  const needsAttention = providerAccounts.some((a) => a.status === "needs-attention");
  const needsSignin = providerAccounts.some((a) => a.status === "needs-signin");
  const connected = providerAccounts.some((a) => a.status === "connected");
  const status: ConnectionItem["status"] = needsAttention
    ? "needs-attention"
    : needsSignin
      ? "needs-signin"
      : connected
        ? "connected"
        : "connected";
  const statusLabel = needsAttention
    ? "Needs attention"
    : needsSignin
      ? "Needs sign-in"
      : connected
        ? "Connected"
        : "Connected · add an account";
  const latest = providerAccounts
    .map((a) => a.updatedAt)
    .sort()
    .at(-1);
  return {
    id: providerId,
    name: catalog?.name ?? providerId,
    summary:
      providerAccounts.length > 0
        ? `${providerAccounts.length} account${providerAccounts.length === 1 ? "" : "s"}`
        : catalog?.summary ?? "Bundled provider",
    lastUsed: latest ? relativeTime(latest) : "Not used yet",
    status,
    statusLabel,
    detailTitle: catalog?.name ?? providerId,
    detailSubtitle: catalog?.summary ?? `Bundled provider · ${providerId}`,
    accounts: providerAccounts.map(mapAccountRecord),
    ops: { readsAllowed: 80, writesMandate: 30, deletesBlocked: 5 },
    usedBy: [],
  };
}

export function mapCustomSourceToConnection(entry: CustomSourceEntry): ConnectionItem {
  const endpoint =
    entry.url ||
    entry.mcpUrl ||
    entry.graphqlEndpoint ||
    entry.grpcEndpoint ||
    entry.webmcpPageUrl ||
    entry.cliCommand ||
    entry.kind;
  return {
    id: entry.id,
    name: entry.name || entry.id,
    summary: `${entry.kind}${entry.trusted ? ", trusted" : ""}`,
    lastUsed: relativeTime(entry.addedAt),
    status: "connected",
    statusLabel: "Connected",
    detailTitle: entry.name || entry.id,
    detailSubtitle: `${entry.kind}${endpoint ? ` · ${endpoint}` : ""}`,
    accounts: [],
    ops: kindOps(entry.kind),
    usedBy: [],
  };
}

const listPendingSourceIdsEffect = (home?: string): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const names = await readdir(getPendingSourcesDir(home));
        return names
          .filter((n) => n.startsWith("psp_") && n.endsWith(".json"))
          .map((n) => n.slice(0, -".json".length));
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listManagedConnectionsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<{
  readonly connections: ConnectionItem[];
  readonly source: "live" | "fixture";
}> => {
  const env = input.env ?? process.env;
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: [...CONNECTIONS],
    empty: [],
    env,
    isLiveUseful: (rows) => rows.length > 0,
    live: Effect.gen(function* () {
      const home = yield* resolveDashboardManagedHomeEffect({
        orgId: input.orgId,
        env,
      }).pipe(Effect.orDie);
      const file = yield* readCustomSourcesFileEffect(home);
      const items: ConnectionItem[] = file.sources.map(mapCustomSourceToConnection);

      const orgId = (input.orgId ?? "").trim();
      const accounts = orgId
        ? yield* listConnectionAccountsEffect({ orgId, env }).pipe(
            Effect.catch(() => Effect.succeed([] as ConnectionAccountRecord[])),
          )
        : [];
      const enabled = orgId
        ? yield* listEnabledConnectionProvidersEffect({ orgId, env }).pipe(
            Effect.catch(() => Effect.succeed([] as string[])),
          )
        : [];

      const providerIds = new Set<string>([
        ...enabled,
        ...accounts.map((a) => a.providerId),
      ]);
      for (const providerId of providerIds) {
        const existingIdx = items.findIndex((c) => c.id === providerId);
        const mapped = mapRegistryProviderToConnection(providerId, accounts);
        if (existingIdx >= 0) {
          // Merge accounts onto an existing custom-source row with the same id.
          items[existingIdx] = {
            ...items[existingIdx]!,
            accounts: mapped.accounts,
            summary:
              mapped.accounts.length > 0
                ? mapped.summary
                : items[existingIdx]!.summary,
            status:
              mapped.status === "needs-attention" || mapped.status === "needs-signin"
                ? mapped.status
                : items[existingIdx]!.status,
            statusLabel:
              mapped.status === "needs-attention" || mapped.status === "needs-signin"
                ? mapped.statusLabel
                : items[existingIdx]!.statusLabel,
          };
        } else {
          items.push(mapped);
        }
      }

      const pendingIds = yield* listPendingSourceIdsEffect(home);
      for (const id of pendingIds) {
        const record = yield* readPendingSourceEffect(id, home);
        if (!record || record.status !== "pending") continue;
        if (items.some((c) => c.id === record.entry.id)) continue;
        items.push({
          id: record.entry.id,
          name: record.entry.name || record.entry.id,
          summary: `Proposed by ${record.proposedBy ?? "an agent"}`,
          lastUsed: "Not connected yet",
          status: "waiting-review",
          statusLabel: "Waiting in Review",
          detailTitle: record.entry.name || record.entry.id,
          detailSubtitle: `${record.entry.kind} — waiting in Review`,
          accounts: [],
          ops: { readsAllowed: 0, writesMandate: 0, deletesBlocked: 0 },
          usedBy: [],
        });
      }

      return items;
    }),
  }).pipe(Effect.map(({ data, source }) => ({ connections: data, source })));
};

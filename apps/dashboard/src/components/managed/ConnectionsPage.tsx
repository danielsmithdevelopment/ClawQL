"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { AddAccountModal } from "@/components/managed/AddAccountModal";
import { AddConnectionModal } from "@/components/managed/AddConnectionModal";
import { CreateKeyModal } from "@/components/managed/CreateKeyModal";
import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import {
  fetchManagedConnections,
  fetchManagedGateway,
  fetchManagedKeys,
  removeManagedConnectionAccount,
  revokeManagedKey,
} from "@/lib/managed/client";
import { type ApiKeyItem, type ConnectionItem } from "@/lib/managed/fixtures";
import { buildKeyGroupMatrix } from "@/lib/managed/key-groups";
import { cn } from "@/lib/utils";

type Tab = "connections" | "keys" | "groups";

function statusTone(status: ConnectionItem["status"]): "ok" | "warn" | "danger" {
  if (status === "connected") return "ok";
  if (status === "waiting-review" || status === "needs-attention") return "warn";
  return "danger";
}

export function ConnectionsPage() {
  const [tab, setTab] = useState<Tab>("connections");
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [connectionsSource, setConnectionsSource] = useState<PageSource>("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [addConnectionOpen, setAddConnectionOpen] = useState(false);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [rotateAccountId, setRotateAccountId] = useState<string | null>(null);
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [keysSource, setKeysSource] = useState<PageSource>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Null until loaded. A guessed address would send the customer's key to the wrong server. */
  const [gatewayBase, setGatewayBase] = useState<string | null>(null);
  const selected = useMemo(
    () => connections.find((c) => c.id === selectedId) ?? connections[0] ?? null,
    [connections, selectedId]
  );
  const keyGroups = useMemo(() => buildKeyGroupMatrix({ keys, connections }), [keys, connections]);

  const reloadConnections = useCallback(() => {
    setConnectionsSource("loading");
    return fetchManagedConnections()
      .then((res) => {
        const next = Array.isArray(res.connections) ? res.connections : [];
        setConnections(next);
        setConnectionsSource(res.source ?? "live");
        setLoadError(null);
        setSelectedId((prev) => {
          if (prev && next.some((c) => c.id === prev)) return prev;
          return next[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        setConnections([]);
        setConnectionsSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load connections.",
            err,
            "Check your connection and try again."
          )
        );
      });
  }, []);

  const reloadKeys = useCallback(() => {
    setKeysSource("loading");
    return fetchManagedKeys()
      .then((res) => {
        setKeys(Array.isArray(res.keys) ? res.keys : []);
        setKeysSource(res.source ?? "live");
        setLoadError(null);
      })
      .catch((err: unknown) => {
        setKeys([]);
        setKeysSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load API keys.",
            err,
            "Check your connection and try again."
          )
        );
      });
  }, []);

  const loadGatewayBase = useCallback(
    () =>
      fetchManagedGateway()
        .then((res) => setGatewayBase(res?.base?.replace(/\/$/, "") || null))
        .catch(() => setGatewayBase(null)),
    []
  );

  useEffect(() => {
    let cancelled = false;
    void fetchManagedKeys()
      .then((res) => {
        if (cancelled) return;
        setKeys(Array.isArray(res.keys) ? res.keys : []);
        setKeysSource(res.source ?? "live");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setKeys([]);
        setKeysSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load API keys.",
            err,
            "Check your connection and try again."
          )
        );
      });
    void fetchManagedConnections()
      .then((res) => {
        if (cancelled) return;
        const next = Array.isArray(res.connections) ? res.connections : [];
        setConnections(next);
        setConnectionsSource(res.source ?? "live");
        setSelectedId((prev) => {
          if (prev && next.some((c) => c.id === prev)) return prev;
          return next[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setConnections([]);
        setConnectionsSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load connections.",
            err,
            "Check your connection and try again."
          )
        );
      });
    void loadGatewayBase();
    return () => {
      cancelled = true;
    };
  }, [loadGatewayBase]);

  return (
    <>
      <PageChrome
        crumbs={
          tab === "keys"
            ? ["Connections & keys", "Keys"]
            : tab === "groups"
              ? ["Connections & keys", "Key groups"]
              : ["Connections & keys"]
        }
        title="Connections & keys"
        description={
          tab === "groups"
            ? "A key group decides what its keys can reach. Give each team only what its agents need."
            : "The services your agents can reach, and the keys that let clients reach Ontologiql. Agents get capabilities, never the credentials."
        }
        actions={
          tab === "keys" ? (
            <Button type="button" onClick={() => setCreateOpen(true)}>
              Create a key
            </Button>
          ) : tab === "groups" ? undefined : (
            <Button
              type="button"
              onClick={() => setAddConnectionOpen(true)}
              data-testid="connections-add"
            >
              Add connection
            </Button>
          )
        }
      >
        {tab === "keys" ? (
          <p className="mb-3 text-xs text-slate-500" data-testid="keys-data-source">
            Keys source:{" "}
            {keysSource === "loading"
              ? "…"
              : keysSource === "failed"
                ? "not loaded"
                : keysSource === "live"
                  ? "Organization keys"
                  : "Sample data"}
          </p>
        ) : null}
        {tab === "connections" ? (
          <p className="mb-3 text-xs text-slate-500" data-testid="connections-data-source">
            Connections source:{" "}
            {connectionsSource === "loading"
              ? "…"
              : connectionsSource === "failed"
                ? "not loaded"
                : connectionsSource === "live"
                  ? "Organization connections"
                  : "Sample data"}
          </p>
        ) : null}

        {loadError ? (
          <PageErrorState
            title="Could not load Connections & keys"
            detail={loadError}
            nextStep="Check your connection and try again, or sign in again if your session expired."
            onRetry={() => {
              void reloadConnections();
              void reloadKeys();
              void loadGatewayBase();
            }}
            testId="connections-load-error"
          />
        ) : null}

        <TabBar
          testIdPrefix="connections-tab"
          ariaLabel="Connections and keys sections"
          value={tab}
          onChange={setTab}
          tabs={[
            {
              id: "connections",
              label: "Connections",
              count: connectionsSource === "failed" ? undefined : connections.length,
            },
            { id: "keys", label: "Keys", count: keysSource === "failed" ? undefined : keys.length },
            {
              id: "groups",
              label: "Key groups",
              count:
                connectionsSource === "failed" || keysSource === "failed"
                  ? undefined
                  : keyGroups.columns.length,
            },
          ]}
        />

        {tab === "connections" ? (
          connectionsSource === "loading" ? (
            <PageLoadingState label="Loading connections…" testId="connections-loading" />
          ) : connectionsSource === "failed" ? null : connections.length === 0 ? (
            <p
              className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
              data-testid="connections-empty"
            >
              No connections yet. Add a source so agents can reach external systems.
            </p>
          ) : (
            <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(16rem,20rem)_1fr]">
              <ul className="space-y-2">
                {connections.map((c) => {
                  const active = selected?.id === c.id;
                  return (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(c.id)}
                        className={cn(
                          "w-full rounded-xl border px-3 py-3 text-left transition-colors",
                          active
                            ? "border-amber-200 bg-amber-50/70"
                            : "border-slate-200 bg-white hover:border-slate-300"
                        )}
                        data-testid={`connection-${c.id}`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="text-sm font-semibold text-slate-900">{c.name}</p>
                            <p className="text-xs text-slate-500">{c.summary}</p>
                            <p className="mt-1 text-[11px] text-slate-400">
                              Last used {c.lastUsed}
                            </p>
                          </div>
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700">
                            <StatusDot tone={statusTone(c.status)} />
                            {c.statusLabel}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>

              {selected ? (
                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm shadow-slate-900/5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        {selected.detailTitle}
                      </h2>
                      <p className="text-sm text-slate-500">{selected.detailSubtitle}</p>
                    </div>
                    {selected.status !== "waiting-review" ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="connections-add-account"
                        onClick={() => {
                          setRotateAccountId(null);
                          setAddAccountOpen(true);
                        }}
                      >
                        Add account
                      </Button>
                    ) : (
                      <DisabledAction
                        variant="outline"
                        size="sm"
                        reason="Approve this connection in Review first"
                        data-testid="connections-add-account"
                      >
                        Add account
                      </DisabledAction>
                    )}
                  </div>

                  {selected.accounts.length > 0 ? (
                    <div className="mt-5 space-y-3">
                      <h3 className="text-sm font-semibold text-slate-900">Accounts</h3>
                      {selected.accounts.map((account) => (
                        <div
                          key={account.id}
                          className={cn(
                            "rounded-lg border px-3 py-3",
                            account.alert
                              ? "border-rose-200 bg-rose-50/60"
                              : "border-slate-200 bg-slate-50/50"
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <p className="text-sm font-medium text-slate-900">{account.handle}</p>
                              <span className="mt-1 inline-block rounded-md bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200">
                                {account.ownershipLabel}
                              </span>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant={account.action === "reconnect" ? "default" : "outline"}
                                data-testid={`connections-rotate-${account.id}`}
                                onClick={() => {
                                  setRotateAccountId(account.id);
                                  setAddAccountOpen(true);
                                }}
                              >
                                {account.action === "reconnect" ? "Reconnect" : "Rotate"}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`connections-remove-${account.id}`}
                                onClick={() => {
                                  if (
                                    !window.confirm(
                                      `Remove account "${account.handle}"? The stored secret is deleted.`
                                    )
                                  ) {
                                    return;
                                  }
                                  void removeManagedConnectionAccount({ accountId: account.id })
                                    .then(() => reloadConnections())
                                    .catch((err: unknown) => {
                                      setLoadError(
                                        formatActionableError(
                                          "Could not remove account.",
                                          err,
                                          "Sign in again if prompted and try again."
                                        )
                                      );
                                    });
                                }}
                              >
                                Remove
                              </Button>
                            </div>
                          </div>
                          <p className="mt-2 text-xs text-slate-600">{account.detail}</p>
                        </div>
                      ))}
                      <p className="text-xs text-slate-500">
                        Personal account results stay private — they never enter org memory, shared
                        audit content, or training.
                      </p>
                    </div>
                  ) : (
                    <p className="mt-5 text-sm text-slate-500">
                      {selected.status === "waiting-review"
                        ? "This connection is waiting in Review before agents can use it."
                        : "No accounts yet. Add an API key or finish OAuth so agents can call this provider."}
                    </p>
                  )}

                  {selected.ops ? (
                    <div className="mt-6">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">What agents can do</h3>
                      </div>
                      <div className="mt-3 grid gap-2 sm:grid-cols-3">
                        <div className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                          <p className="text-xs font-medium">Reads, allowed</p>
                          <p className="text-lg font-semibold">{selected.ops.readsAllowed}</p>
                        </div>
                        <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                          <p className="text-xs font-medium">Writes, need a mandate</p>
                          <p className="text-lg font-semibold">{selected.ops.writesMandate}</p>
                        </div>
                        <div className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-900">
                          <p className="text-xs font-medium">Deletes, blocked</p>
                          <p className="text-lg font-semibold">{selected.ops.deletesBlocked}</p>
                        </div>
                      </div>
                      <p className="mt-2 text-xs text-slate-500">
                        Set automatically from the API spec. Overrides are recorded in the audit
                        trail.
                      </p>
                    </div>
                  ) : null}

                  {selected.usedBy.length > 0 ? (
                    <div className="mt-6">
                      <h3 className="text-sm font-semibold text-slate-900">Used by</h3>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {selected.usedBy.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="mt-6 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
                    Tokens are kept in Vault and injected at call time. No agent ever sees them.
                  </div>
                </div>
              ) : null}
            </div>
          )
        ) : null}

        {tab === "keys" ? (
          keysSource === "loading" ? (
            <PageLoadingState label="Loading API keys…" testId="keys-loading" />
          ) : keysSource === "failed" ? null : keys.length === 0 ? (
            <p
              className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
              data-testid="keys-empty"
            >
              No API keys yet. Create a key so clients can reach this org&apos;s gateway.
            </p>
          ) : (
            <div className="space-y-3" data-testid="keys-table">
              <div
                role="region"
                aria-label="API keys"
                tabIndex={0}
                className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm shadow-slate-900/5"
              >
                <table className="w-full min-w-[48rem] text-left text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-3 font-medium">Key</th>
                      <th className="px-4 py-3 font-medium">Group</th>
                      <th className="px-4 py-3 font-medium">Can use</th>
                      <th className="px-4 py-3 font-medium">Last used</th>
                      <th className="px-4 py-3 font-medium">Expires</th>
                      <th className="px-4 py-3">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {keys.map((key) => (
                      <tr key={key.id} className="hover:bg-slate-50/80">
                        <td className="px-4 py-3">
                          <p className="font-medium text-slate-900">{key.name}</p>
                          {key.endsIn ? (
                            <p className="text-xs text-slate-500">ends in {key.endsIn}</p>
                          ) : (
                            <p className="font-mono text-xs text-slate-500">{key.id}…</p>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-600">{key.keyGroup}</td>
                        <td className="px-4 py-3 text-slate-600">{key.canUse}</td>
                        <td className="px-4 py-3 text-slate-600">{key.lastUsed ?? "—"}</td>
                        <td
                          className={cn(
                            "px-4 py-3 text-slate-600",
                            key.expiresHighlight && "bg-amber-50 font-medium text-amber-950"
                          )}
                        >
                          {key.expiresLabel}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`Revoke ${key.name}`}
                            data-testid={`keys-revoke-${key.id}`}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  `Revoke "${key.name}"? Anything using this key stops working. This cannot be undone.`
                                )
                              ) {
                                return;
                              }
                              void revokeManagedKey({ keyId: key.id })
                                .then(() => reloadKeys())
                                .catch((err: unknown) => {
                                  setLoadError(
                                    formatActionableError("Could not revoke the key.", err)
                                  );
                                });
                            }}
                          >
                            Revoke
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-slate-500">
                Only a hash of each key is stored, so a lost key can&apos;t be shown again; revoke
                it and create a new one. Revoking takes effect within seconds.
              </p>
            </div>
          )
        ) : null}

        {tab === "groups" ? (
          <KeyGroupsMatrix columns={keyGroups.columns} matrix={keyGroups.matrix} />
        ) : null}
      </PageChrome>

      <CreateKeyModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(key) => setKeys((prev) => [key, ...prev])}
        gatewayBase={gatewayBase}
      />

      <AddConnectionModal
        open={addConnectionOpen}
        onClose={() => setAddConnectionOpen(false)}
        onAdded={(providerId) => {
          void reloadConnections().then(() => setSelectedId(providerId));
        }}
      />

      {selected ? (
        <AddAccountModal
          open={addAccountOpen}
          onClose={() => {
            setAddAccountOpen(false);
            setRotateAccountId(null);
          }}
          onSaved={() => {
            void reloadConnections();
          }}
          providerId={selected.id}
          providerName={selected.name}
          supportsOAuth={/google|microsoft|slack/i.test(selected.id)}
          accountId={rotateAccountId ?? undefined}
          mode={rotateAccountId ? "rotate" : "add"}
        />
      ) : null}
    </>
  );
}

function permBadge(kind: "none" | "read" | "read-write" | "tag" | "skills", label: string) {
  if (kind === "none") {
    return <span className="text-xs text-slate-400">None</span>;
  }
  if (kind === "read") {
    return (
      <span className="inline-block rounded-md bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
        {label}
      </span>
    );
  }
  if (kind === "read-write") {
    return (
      <span className="inline-block rounded-md bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
        {label}
      </span>
    );
  }
  return (
    <span className="inline-block rounded-md bg-emerald-100 px-2 py-0.5 font-mono text-xs font-medium text-emerald-800">
      {label}
    </span>
  );
}

function KeyGroupsMatrix({
  columns,
  matrix,
}: {
  columns: readonly { id: string; name: string; keys: number }[];
  matrix: readonly {
    reaches: string;
    cells: readonly { kind: "none" | "read" | "read-write" | "tag" | "skills"; label: string }[];
  }[];
}) {
  if (columns.length === 0) {
    return (
      <p
        className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
        data-testid="key-groups-empty"
      >
        No key groups yet. Groups appear when issued keys are assigned to a team.
      </p>
    );
  }
  return (
    <div className="space-y-3" data-testid="key-groups-matrix">
      <div className="flex flex-col gap-2 text-xs text-slate-600 sm:flex-row sm:flex-wrap sm:items-center">
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="shrink-0 rounded-md bg-emerald-100 px-1.5 py-0.5 font-medium text-emerald-800">
            Read
          </span>
          <span>allowed</span>
        </span>
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="shrink-0 rounded-md bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900">
            Read and write
          </span>
          <span>writes need a mandate every time</span>
        </span>
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="shrink-0 text-slate-400">None</span>
          <span>can&apos;t reach it</span>
        </span>
        <span className="text-slate-500">Deletes stay blocked for every group.</span>
      </div>
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full min-w-[48rem] text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-3 font-medium">Reaches</th>
              {columns.map((col) => (
                <th key={col.id} className="px-4 py-3 font-medium">
                  {col.name}
                  <span className="mt-0.5 block font-normal normal-case text-slate-400">
                    {col.keys} keys
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {matrix.map((row) => (
              <tr key={row.reaches}>
                <td className="px-4 py-3 font-medium text-slate-900">{row.reaches}</td>
                {row.cells.map((cell, i) => (
                  <td key={`${row.reaches}-${columns[i]!.id}`} className="px-4 py-3">
                    {permBadge(cell.kind, cell.label)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        A personal account is never part of a key group. Its results stay with the person who
        connected it.
      </p>
    </div>
  );
}

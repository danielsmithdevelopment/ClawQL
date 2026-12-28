"use client";

import { useCallback, useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { Button } from "@/components/ui/button";
import {
  configureManagedSecretsManager,
  disconnectManagedSecretsManager,
  fetchManagedSecretsStatus,
  importManagedSecretsField,
  listManagedSecretsFields,
  listManagedSecretsItems,
  listManagedSecretsVaults,
  type SecretsManagerFieldRow,
  type SecretsManagerStatus,
  type SecretsManagerTitleRow,
} from "@/lib/managed/client";

const MODEL_PROPERTIES = [
  "openaiApiKey",
  "anthropicApiKey",
  "claudeApiKey",
  "codexApiKey",
  "geminiApiKey",
  "googleApiKey",
  "xaiApiKey",
  "cursorApiKey",
] as const;

function sessionLooksAdmin(role: string): boolean {
  return /admin|owner/i.test(role);
}

export function SecretsPage() {
  const session = useManagedSession();
  const admin = sessionLooksAdmin(session.role);
  const [status, setStatus] = useState<SecretsManagerStatus | null>(null);
  const [mode, setMode] = useState<"connect" | "service_account">("connect");
  const [endpoint, setEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [vaults, setVaults] = useState<SecretsManagerTitleRow[]>([]);
  const [items, setItems] = useState<SecretsManagerTitleRow[]>([]);
  const [fields, setFields] = useState<SecretsManagerFieldRow[]>([]);
  const [vaultId, setVaultId] = useState("");
  const [itemId, setItemId] = useState("");
  const [fieldId, setFieldId] = useState("");
  const [vaultProperty, setVaultProperty] = useState<(typeof MODEL_PROPERTIES)[number]>(
    "openaiApiKey",
  );
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(admin);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const applyStatus = useCallback((next: SecretsManagerStatus) => {
    setStatus(next);
    if (next.mode) setMode(next.mode);
    if (next.endpoint) setEndpoint(next.endpoint);
  }, []);

  const reloadStatus = useCallback(() => {
    if (!admin) return;
    setLoading(true);
    setError(null);
    setReloadTick((n) => n + 1);
  }, [admin]);

  useEffect(() => {
    if (!admin) return;
    let cancelled = false;
    void fetchManagedSecretsStatus()
      .then((next) => {
        if (!cancelled) applyStatus(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(
            formatActionableError(
              "Could not load secrets manager status.",
              cause,
              "Check your connection and try again."
            )
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [admin, applyStatus, reloadTick]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageChrome
      crumbs={["Secrets"]}
      title="Secrets"
      description="Import selected Agent Chat model keys from a Connect-compatible secrets manager into this org vault. Listing shows titles only. Imported values are write-only."
    >
      {!admin ? (
        <p className="text-sm text-slate-600" data-testid="secrets-admin-required">
          Org admin role required to configure or import secrets.
        </p>
      ) : (
        <div className="space-y-6" data-testid="secrets-page">
          {loading ? (
            <PageLoadingState label="Loading secrets manager status…" testId="secrets-loading" />
          ) : null}
          <p className="text-sm text-slate-500">
            This page talks to the HTTP endpoint you configure with a token stored in the org
            vault. It does not read the local 1Password app, keychains, or other application
            credential files. A successful import writes the org vault only. It does not copy server
            environment keys.
          </p>

          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Manager connection</h2>
            <p className="mt-1 text-sm text-slate-500">
              Connect uses a Connect server URL. Service-account style uses a service-account token
              against the same Connect-compatible HTTP API. The server address is resolved and the
              request connects directly to it. Link-local and metadata addresses are refused. The
              token is never shown again after save.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-sm text-slate-800">
                Mode
                <select
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-mode"
                  value={mode}
                  disabled={busy}
                  onChange={(event) =>
                    setMode(event.target.value === "service_account" ? "service_account" : "connect")
                  }
                >
                  <option value="connect">1Password Connect</option>
                  <option value="service_account">Service-account token</option>
                </select>
              </label>
              <label className="text-sm text-slate-800">
                Endpoint
                <input
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-endpoint"
                  value={endpoint}
                  disabled={busy}
                  onChange={(event) => setEndpoint(event.target.value)}
                  placeholder="https://connect.example:8080"
                  autoComplete="off"
                />
              </label>
              <label className="text-sm text-slate-800 sm:col-span-2">
                Token
                <input
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-token"
                  type="password"
                  value={token}
                  disabled={busy}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder={
                    status?.tokenLastFour ? `Stored token …${status.tokenLastFour}` : "Paste token"
                  }
                  autoComplete="new-password"
                />
              </label>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                type="button"
                data-testid="secrets-configure"
                disabled={busy || !endpoint.trim() || !token.trim()}
                onClick={() =>
                  void run(async () => {
                    const next = await configureManagedSecretsManager({ mode, endpoint, token });
                    setStatus(next);
                    setToken("");
                    setVaults([]);
                    setItems([]);
                    setFields([]);
                    setMessage("Connection saved. The token is stored in the org vault.");
                  })
                }
              >
                Save connection
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="secrets-disconnect"
                disabled={busy || !status?.configured}
                onClick={() =>
                  void run(async () => {
                    const next = await disconnectManagedSecretsManager();
                    setStatus(next);
                    setVaults([]);
                    setItems([]);
                    setFields([]);
                    setMessage("Disconnected.");
                  })
                }
              >
                Disconnect
              </Button>
            </div>
            {status?.configured ? (
              <p className="mt-3 text-sm text-slate-600" data-testid="secrets-configured">
                Configured · {status.mode} · token …{status.tokenLastFour}
              </p>
            ) : (
              <p className="mt-3 text-sm text-slate-500">No manager connection saved.</p>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Import into org vault</h2>
            <p className="mt-1 text-sm text-slate-500">
              Vaults and items are listed by title. Field values stay on the server and are written
              to org vault properties used by Agent Chat. The console never displays imported
              values.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                data-testid="secrets-list-vaults"
                disabled={busy || !status?.configured}
                onClick={() =>
                  void run(async () => {
                    const next = await listManagedSecretsVaults();
                    setVaults(next);
                    setItems([]);
                    setFields([]);
                    setVaultId("");
                    setItemId("");
                    setFieldId("");
                  })
                }
              >
                List vaults
              </Button>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-sm text-slate-800">
                Vault
                <select
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-vault"
                  value={vaultId}
                  disabled={busy || vaults.length === 0}
                  onChange={(event) => {
                    const next = event.target.value;
                    setVaultId(next);
                    setItems([]);
                    setFields([]);
                    setItemId("");
                    setFieldId("");
                    if (!next) return;
                    void run(async () => {
                      setItems(await listManagedSecretsItems(next));
                    });
                  }}
                >
                  <option value="">Select vault title</option>
                  {vaults.map((vault) => (
                    <option key={vault.id} value={vault.id}>
                      {vault.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm text-slate-800">
                Item
                <select
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-item"
                  value={itemId}
                  disabled={busy || items.length === 0}
                  onChange={(event) => {
                    const next = event.target.value;
                    setItemId(next);
                    setFields([]);
                    setFieldId("");
                    if (!next || !vaultId) return;
                    void run(async () => {
                      setFields(await listManagedSecretsFields({ vaultId, itemId: next }));
                    });
                  }}
                >
                  <option value="">Select item title</option>
                  {items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm text-slate-800">
                Field
                <select
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-field"
                  value={fieldId}
                  disabled={busy || fields.length === 0}
                  onChange={(event) => setFieldId(event.target.value)}
                >
                  <option value="">Select field label</option>
                  {fields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm text-slate-800">
                Org vault property
                <select
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2"
                  data-testid="secrets-property"
                  value={vaultProperty}
                  disabled={busy}
                  onChange={(event) =>
                    setVaultProperty(event.target.value as (typeof MODEL_PROPERTIES)[number])
                  }
                >
                  {MODEL_PROPERTIES.map((prop) => (
                    <option key={prop} value={prop}>
                      {prop}
                      {status?.modelProperties?.[prop] ? " · set" : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="mt-4">
              <Button
                type="button"
                data-testid="secrets-import"
                disabled={busy || !vaultId || !itemId || !fieldId}
                onClick={() =>
                  void run(async () => {
                    const result = await importManagedSecretsField({
                      vaultId,
                      itemId,
                      fieldId,
                      vaultProperty,
                    });
                    applyStatus(await fetchManagedSecretsStatus());
                    setMessage(`Imported ${result.vaultProperty} into the org vault.`);
                  })
                }
              >
                Import selected field
              </Button>
            </div>
            <ul className="mt-4 grid gap-1 text-sm text-slate-600 sm:grid-cols-2">
              {MODEL_PROPERTIES.map((prop) => (
                <li key={prop} data-testid={`secrets-prop-${prop}`}>
                  {prop}: {status?.modelProperties?.[prop] ? "set (write-only)" : "not set"}
                </li>
              ))}
            </ul>
          </section>

          {message ? (
            <p className="text-sm text-emerald-700" data-testid="secrets-ok">
              {message}
            </p>
          ) : null}
          {error ? (
            <PageErrorState
              title="Secrets manager error"
              detail={formatActionableError(error)}
              nextStep="Check the endpoint URL, token, and network connection, then try again."
              onRetry={reloadStatus}
              testId="secrets-error"
            />
          ) : null}
        </div>
      )}
    </PageChrome>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { DocumentDataPolicySection } from "@/components/managed/DocumentDataPolicySection";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { Button } from "@/components/ui/button";
import { fetchManagedSettings, saveManagedSettings } from "@/lib/managed/client";
import { ORG_DELETE_AUDIT_RETENTION_NOTICE } from "@/lib/managed/live/audit-export-copy";
import { KEPT_AFTER_ORG_DELETE } from "@/lib/managed/org-delete-kept-copy";
import type { ManagedSettingsBundle } from "@/lib/managed/live/settings";
import { PRODUCT_CLOUD_HOST } from "clawql-core/product-identity";
import { cn } from "@/lib/utils";

type Section = "general" | "signin" | "privacy" | "network" | "advanced";

const SECTIONS: readonly { id: Section; label: string }[] = [
  { id: "general", label: "General" },
  { id: "signin", label: "Sign-in & security" },
  { id: "privacy", label: "Data & privacy" },
  { id: "network", label: "Network" },
  { id: "advanced", label: "Advanced" },
];

const CRUMB: Record<Section, string> = {
  general: "General",
  signin: "Sign-in & security",
  privacy: "Data & privacy",
  network: "Network",
  advanced: "Advanced",
};

export function SettingsPage() {
  const session = useManagedSession();
  const orgName = session.orgName || "your organization";
  const searchParams = useSearchParams();
  const linkedSection = searchParams.get("section");
  const [section, setSection] = useState<Section>(
    () => SECTIONS.find((item) => item.id === linkedSection)?.id ?? "general"
  );
  const e2eRole = searchParams.get("e2eRole");
  const memberReadOnly = e2eRole === "member" || !/admin|owner/i.test(session.role);
  const [settings, setSettings] = useState<ManagedSettingsBundle | null>(null);
  const [source, setSource] = useState<PageSource>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(orgName);
  const [timeZoneDraft, setTimeZoneDraft] = useState("");
  const [securityContactDraft, setSecurityContactDraft] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [requireOrgVaultDraft, setRequireOrgVaultDraft] = useState(false);
  const [auditRetentionDaysDraft, setAuditRetentionDaysDraft] = useState("");
  const [auditRetentionBusy, setAuditRetentionBusy] = useState(false);
  const [auditRetentionMessage, setAuditRetentionMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const loadSettings = useCallback(() => {
    setSource("loading");
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedSettings()
      .then((res) => {
        if (cancelled) return;
        const { source: src, ...data } = res;
        setSettings(data);
        setSource(src);
        setNameDraft(data.org.name);
        setTimeZoneDraft(data.org.timeZone);
        setSecurityContactDraft(data.org.securityContact);
        setRequireOrgVaultDraft(data.agentChatRequireOrgVaultCredentials === true);
        setAuditRetentionDaysDraft(
          typeof data.auditLogRetentionDays === "number" ? String(data.auditLogRetentionDays) : ""
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSettings(null);
        setSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load organization settings.",
            err,
            "Check your connection and try again."
          )
        );
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  // Anything typed before the saved settings arrive would be overwritten by them.
  const locked = memberReadOnly || source === "loading";
  const org = settings?.org ?? {
    name: orgName,
    consoleAddress: PRODUCT_CLOUD_HOST,
    dataRegion: "—",
    timeZone: "—",
    securityContact: "",
  };

  return (
    <PageChrome
      crumbs={["Settings", CRUMB[section]]}
      title="Settings"
      description={`Org-wide rules for ${orgName}. Every change here is recorded in the audit log.`}
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="settings-data-source">
        Settings source:{" "}
        {source === "loading"
          ? "…"
          : source === "failed"
            ? "not loaded"
            : source === "live"
              ? "Org record"
              : "Sample data"}
      </p>
      {loadError ? (
        <PageErrorState
          title="Could not load Settings"
          detail={loadError}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={loadSettings}
          testId="settings-load-error"
        />
      ) : null}
      {source === "loading" ? (
        <PageLoadingState label="Loading settings…" testId="settings-loading" className="mb-4" />
      ) : null}
      {memberReadOnly ? (
        <div
          className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          data-testid="settings-member-readonly"
        >
          Members cannot edit settings — this view is read-only.
        </div>
      ) : null}
      {/* After a failed load the form would be blank, and saving it would clear the real values. */}
      <div className={cn("grid gap-6 lg:grid-cols-[14rem_1fr]", source === "failed" && "hidden")}>
        <nav aria-label="Settings sections" className="space-y-1" data-testid="settings-nav">
          {SECTIONS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? "true" : undefined}
              onClick={() => setSection(id)}
              className={cn(
                "flex min-h-11 w-full items-center rounded-lg px-3 py-2 text-left text-sm",
                section === id
                  ? "bg-white font-medium text-slate-900 shadow-sm ring-1 ring-slate-200"
                  : "text-slate-600 hover:bg-white/60"
              )}
              data-testid={`settings-nav-${id}`}
            >
              {label}
            </button>
          ))}
        </nav>

        {section === "general" ? (
          <section
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
            data-testid="settings-general"
          >
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Organization
            </p>
            <div className="mt-4 space-y-5">
              <label className="block text-sm">
                <span className="font-medium text-slate-800">Name</span>
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  disabled={locked}
                  readOnly={memberReadOnly}
                  className="mt-1.5 h-9 w-full max-w-md rounded-lg border border-slate-200 px-3 disabled:bg-slate-50"
                  data-testid="settings-org-name"
                />
              </label>
              <div className="flex flex-wrap items-start justify-between gap-3 text-sm">
                <div>
                  <p className="font-medium text-slate-800">Console address</p>
                </div>
                <p className="font-mono text-sm text-slate-700">{org.consoleAddress}</p>
              </div>
              <div className="flex flex-wrap items-start justify-between gap-3 text-sm">
                <div>
                  <p className="font-medium text-slate-800">Data region</p>
                </div>
                <p className="text-sm text-slate-700">{org.dataRegion}</p>
              </div>
              <label className="block text-sm">
                <span className="font-medium text-slate-800">Default time zone</span>
                <input
                  type="text"
                  value={timeZoneDraft}
                  onChange={(e) => setTimeZoneDraft(e.target.value)}
                  disabled={locked}
                  readOnly={memberReadOnly}
                  className="mt-1.5 h-9 w-full max-w-md rounded-lg border border-slate-200 px-3 disabled:bg-slate-50"
                  data-testid="settings-org-timezone"
                />
              </label>
              <label className="block text-sm">
                <span className="font-medium text-slate-800">Security contact</span>
                <input
                  type="email"
                  value={securityContactDraft}
                  onChange={(e) => setSecurityContactDraft(e.target.value)}
                  disabled={locked}
                  readOnly={memberReadOnly}
                  placeholder="Not set"
                  className="mt-1.5 h-9 w-full max-w-md rounded-lg border border-slate-200 px-3 disabled:bg-slate-50"
                  data-testid="settings-org-security-contact"
                />
              </label>
            </div>
            <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
              {saveError ? (
                <p className="text-sm text-rose-700" role="alert" data-testid="settings-save-error">
                  {saveError}
                </p>
              ) : null}
              {saveMessage ? (
                <p className="text-sm text-emerald-800" data-testid="settings-save-ok">
                  {saveMessage}
                </p>
              ) : null}
              <Button
                type="button"
                disabled={locked || saveBusy}
                data-testid="settings-save"
                onClick={() => {
                  setSaveBusy(true);
                  setSaveError(null);
                  setSaveMessage(null);
                  void saveManagedSettings({
                    name: nameDraft.trim() || org.name,
                    timeZone: timeZoneDraft.trim() || org.timeZone,
                    securityContact: securityContactDraft.trim(),
                  })
                    .then(() => {
                      setSaveMessage("Settings saved.");
                      setSettings((prev) =>
                        prev
                          ? {
                              ...prev,
                              org: {
                                ...prev.org,
                                name: nameDraft.trim() || org.name,
                                timeZone: timeZoneDraft.trim() || org.timeZone,
                                securityContact: securityContactDraft.trim(),
                              },
                            }
                          : prev
                      );
                    })
                    .catch((e: unknown) => {
                      setSaveError(e instanceof Error ? e.message : String(e));
                    })
                    .finally(() => setSaveBusy(false));
                }}
              >
                {saveBusy ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </section>
        ) : null}

        {section === "signin" ? (
          <div className="space-y-4" data-testid="settings-signin">
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Single sign-on</h2>
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600">
                  <StatusDot tone="neutral" /> Sales-assisted setup
                </span>
              </div>
              <p className="mt-3 text-sm text-slate-600">
                Signed in as {session.email}. Enterprise SSO/SAML is sales-assisted — there is no
                self-serve console SSO wizard. When configured, humans sign in through your
                organization&apos;s identity provider; passkeys and MFA stay with that provider.
              </p>
            </section>
          </div>
        ) : null}

        {section === "privacy" ? (
          <div className="space-y-4" data-testid="settings-privacy">
            <DocumentDataPolicySection readOnly={memberReadOnly} />
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Retention</h2>
              </div>
              <ul className="mt-4 space-y-3">
                {(settings?.retention ?? []).map((row) => (
                  <li
                    key={row.label}
                    className="flex flex-wrap items-start justify-between gap-2 text-sm"
                  >
                    <div>
                      <p className="font-medium text-slate-800">{row.label}</p>
                      <p className="text-xs text-slate-500">{row.help}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <p className="text-slate-700">{row.value}</p>
                    </div>
                  </li>
                ))}
                {!settings?.retention?.length ? (
                  <li className="text-sm text-slate-500" data-testid="settings-retention-empty">
                    Retention defaults apply once the org is provisioned.
                  </li>
                ) : null}
              </ul>
              <div className="mt-4 border-t border-slate-100 pt-4">
                <label
                  htmlFor="audit-log-retention-days"
                  className="block text-sm font-medium text-slate-800"
                >
                  Audit log retention preference (days, optional)
                </label>
                <p className="mt-1 text-xs text-slate-500">
                  Leave blank if no retention period is set. Saving a number records your preference
                  only and does not automatically delete audit records.
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <input
                    id="audit-log-retention-days"
                    type="number"
                    min={1}
                    max={3650}
                    step={1}
                    placeholder="Not set"
                    disabled={locked || auditRetentionBusy}
                    value={auditRetentionDaysDraft}
                    onChange={(e) => setAuditRetentionDaysDraft(e.target.value)}
                    data-testid="settings-audit-retention-days"
                    className="w-36 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={locked || auditRetentionBusy}
                    data-testid="settings-save-audit-retention"
                    onClick={() => {
                      setAuditRetentionBusy(true);
                      setAuditRetentionMessage(null);
                      void (async () => {
                        try {
                          const trimmed = auditRetentionDaysDraft.trim();
                          const value = trimmed === "" ? null : Number(trimmed);
                          if (
                            value !== null &&
                            (!Number.isInteger(value) || value < 1 || value > 3650)
                          ) {
                            setAuditRetentionMessage(
                              "Enter a whole number between 1 and 3650, or leave blank."
                            );
                            return;
                          }
                          await saveManagedSettings({ auditLogRetentionDays: value });
                          setAuditRetentionMessage(
                            value === null
                              ? "Cleared audit log retention preference."
                              : `Saved preference (${value} days; no automatic deletion).`
                          );
                        } catch (err) {
                          setAuditRetentionMessage(
                            err instanceof Error
                              ? err.message
                              : "Could not save retention preference."
                          );
                        } finally {
                          setAuditRetentionBusy(false);
                        }
                      })();
                    }}
                  >
                    {auditRetentionBusy ? "Saving…" : "Save preference"}
                  </Button>
                  {auditRetentionMessage ? (
                    <p
                      className="text-xs text-slate-600"
                      data-testid="settings-audit-retention-message"
                    >
                      {auditRetentionMessage}
                    </p>
                  ) : null}
                </div>
              </div>
            </section>
            <ExportOrgDataSection readOnly={memberReadOnly} orgName={orgName} />
          </div>
        ) : null}

        {section === "network" ? (
          <div className="space-y-4" data-testid="settings-network">
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Webhook domains</h2>
              </div>
              {(settings?.webhookHosts.length ?? 0) === 0 ? (
                <p className="mt-3 text-sm text-slate-500" data-testid="settings-webhooks-empty">
                  No webhook domains allowlisted yet.
                </p>
              ) : (
                <ul className="mt-3 space-y-2 text-sm">
                  {settings!.webhookHosts.map((h) => (
                    <li key={h.host} className="flex justify-between gap-2">
                      <span className="font-mono text-slate-800">{h.host}</span>
                      <span className="flex items-center gap-3 text-slate-500">
                        {h.subscriptions} subscriptions
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Egress domains</h2>
              </div>
              {(settings?.egressDomains.length ?? 0) === 0 ? (
                <p className="mt-3 text-sm text-slate-500" data-testid="settings-egress-empty">
                  No egress allowlist entries yet.
                </p>
              ) : (
                <ul className="mt-3 space-y-1 font-mono text-sm text-slate-700">
                  {settings!.egressDomains.map((d) => (
                    <li key={d} className="flex items-center justify-between gap-2">
                      <span>{d}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : null}

        {section === "advanced" ? (
          <AdvancedSection
            readOnly={memberReadOnly}
            orgName={orgName}
            requireOrgVault={requireOrgVaultDraft}
            onRequireOrgVaultChange={setRequireOrgVaultDraft}
            onSaveRequireOrgVault={async (value) => {
              setSaveBusy(true);
              setSaveError(null);
              setSaveMessage(null);
              try {
                await saveManagedSettings({ agentChatRequireOrgVaultCredentials: value });
                setRequireOrgVaultDraft(value);
                setSaveMessage(
                  value
                    ? "Agent Chat will run a key-based agent only with an org vault key."
                    : "Agent Chat may use server credentials when the org vault has no key."
                );
              } catch (cause) {
                setSaveError(cause instanceof Error ? cause.message : String(cause));
              } finally {
                setSaveBusy(false);
              }
            }}
            saveBusy={saveBusy || source === "loading"}
            saveMessage={saveMessage}
            saveError={saveError}
          />
        ) : null}
      </div>
    </PageChrome>
  );
}

type ExportReportSummary = {
  readonly scope: "org" | "self";
  readonly exportedAt: string;
  readonly expiresAt: string;
  readonly includedCounts: {
    readonly notes: number;
    readonly threads: number;
    readonly documents: number;
    readonly originals: number;
    readonly pageImages: number;
    readonly jobs: number;
    readonly totalEntries: number;
  };
  readonly omittedCategories: Readonly<Record<string, number>>;
  readonly omittedOtherMembersPrivateItems: {
    readonly notes: number;
    readonly threads: number;
    readonly documents: number;
    readonly originals: number;
    readonly pageImages: number;
    readonly jobs: number;
    readonly total: number;
  };
};

type ExportJobResponse = {
  readonly exportId: string;
  readonly scope: "org" | "self";
  readonly status: "queued" | "running" | "ready" | "failed" | "expired";
  readonly filename: string;
  readonly expiresAt: string;
  readonly sizeBytes?: number;
  readonly statusUrl: string;
  readonly downloadUrl: string;
  readonly report?: ExportReportSummary;
  readonly error?: string;
};

function ExportOrgDataSection({
  readOnly = false,
  orgName,
}: {
  readOnly?: boolean;
  orgName: string;
}) {
  const isAdmin = !readOnly;
  const [message, setMessage] = useState<string | null>(null);
  const [busyScope, setBusyScope] = useState<"org" | "self" | null>(null);
  const [activeJob, setActiveJob] = useState<ExportJobResponse | null>(null);

  const startExport = (scope: "org" | "self") => {
    setBusyScope(scope);
    setMessage(null);
    void (async () => {
      try {
        const res = await fetch("/org/export", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope }),
        });
        const body = (await res.json().catch(() => ({}))) as Partial<ExportJobResponse> & {
          error?: string;
        };
        if (!res.ok || !body.exportId || !body.statusUrl) {
          setMessage(body.error ?? `Export refused (${res.status})`);
          return;
        }
        setActiveJob(body as ExportJobResponse);
        setMessage("Building export in the background…");

        for (let attempt = 0; attempt < 240; attempt += 1) {
          await new Promise<void>((r) => setTimeout(r, 500));
          const pollRes = await fetch(body.statusUrl, { method: "GET" });
          const pollBody = (await pollRes
            .json()
            .catch(() => ({}))) as Partial<ExportJobResponse> & {
            error?: string;
          };
          if (!pollRes.ok) {
            setMessage(pollBody.error ?? `Export status error (${pollRes.status})`);
            return;
          }
          if (pollBody.exportId) {
            setActiveJob(pollBody as ExportJobResponse);
          }
          if (pollBody.status === "ready") {
            setMessage("Export ready. Download link expires in 24 hours.");
            return;
          }
          if (pollBody.status === "failed" || pollBody.status === "expired") {
            setMessage(pollBody.error ?? `Export ${pollBody.status}`);
            return;
          }
        }
        setMessage("Export is still running in the background. Check back shortly.");
      } catch (err) {
        setMessage(err instanceof Error ? err.message : "Export failed");
      } finally {
        setBusyScope(null);
      }
    })();
  };

  const report = activeJob?.report;
  const omittedPrivate = report?.omittedOtherMembersPrivateItems;
  const omittedCategoryCount = report
    ? Object.values(report.omittedCategories).reduce((sum, n) => sum + n, 0)
    : 0;

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <h2 className="text-sm font-semibold text-slate-900">Export data</h2>
      <p className="mt-1 text-sm text-slate-500">
        {isAdmin
          ? `Export ${orgName}'s allow-listed organization data in the background (Markdown notes, threads, readable originals and scan page pictures, document list, settings, non-secret connection/key/computer metadata, and the console audit feed). Secrets, keys, databases, staging files, terminal output, and workspaces are excluded and reported in export-report.json. Organization exports exclude other members' private items; each member can export their own private items below.`
          : `Export your own data from ${orgName} in the background (your private notes, private threads, private documents, originals, and scan page pictures, plus shared organization items you can read). Organization-wide billing/admin settings and other members' private items are excluded.`}
      </p>
      <p className="mt-1 text-xs text-slate-500">
        Requires a recent sign-in (within 5 minutes) to start and download. Download links expire
        after 24 hours.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {isAdmin ? (
          <Button
            type="button"
            variant="outline"
            disabled={busyScope !== null}
            data-testid="settings-export-org"
            onClick={() => startExport("org")}
          >
            {busyScope === "org" ? "Building org export…" : "Export org data"}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          disabled={busyScope !== null}
          data-testid="settings-export-self"
          onClick={() => startExport("self")}
        >
          {busyScope === "self" ? "Building my export…" : "Export my data"}
        </Button>
        {message ? (
          <p className="text-sm text-slate-700" data-testid="settings-export-org-message">
            {message}
          </p>
        ) : null}
      </div>
      {activeJob?.status === "ready" && report ? (
        <div
          className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700"
          data-testid="settings-export-report"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-medium text-slate-900">
                {activeJob.scope === "org" ? "Organization export ready" : "Personal export ready"}
              </p>
              <p className="text-xs text-slate-500">
                {report.includedCounts.totalEntries} archive entries • Expires{" "}
                {new Date(activeJob.expiresAt).toLocaleString()}
              </p>
            </div>
            <a
              href={activeJob.downloadUrl}
              download={activeJob.filename}
              className="inline-flex min-h-11 items-center rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 shadow-xs hover:bg-slate-100"
              data-testid="settings-export-download-link"
            >
              Download export (.zip)
            </a>
          </div>
          <dl className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-slate-500">Included items</dt>
              <dd className="font-medium text-slate-800">
                {report.includedCounts.notes} notes, {report.includedCounts.threads} threads,{" "}
                {report.includedCounts.originals} originals, {report.includedCounts.pageImages} page
                pictures, {report.includedCounts.jobs} jobs
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Excluded by allow-list</dt>
              <dd className="font-medium text-slate-800">
                {omittedCategoryCount} non-exportable paths recorded in export-report.json
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Other members&apos; private items excluded</dt>
              <dd
                className="font-medium text-slate-800"
                data-testid="settings-export-omitted-private"
              >
                {omittedPrivate
                  ? `${omittedPrivate.total} total (${omittedPrivate.notes} notes, ${omittedPrivate.threads} threads, ${omittedPrivate.documents} documents, ${omittedPrivate.originals} originals, ${omittedPrivate.pageImages} page pictures, ${omittedPrivate.jobs} jobs)`
                  : "0"}
              </dd>
            </div>
          </dl>
        </div>
      ) : null}
    </section>
  );
}

function AdvancedSection({
  readOnly = false,
  orgName,
  requireOrgVault,
  onRequireOrgVaultChange,
  onSaveRequireOrgVault,
  saveBusy,
  saveMessage,
  saveError,
}: {
  readOnly?: boolean;
  orgName: string;
  requireOrgVault: boolean;
  onRequireOrgVaultChange: (value: boolean) => void;
  onSaveRequireOrgVault: (value: boolean) => Promise<void>;
  saveBusy: boolean;
  saveMessage: string | null;
  saveError: string | null;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [computerStatuses, setComputerStatuses] = useState<
    readonly {
      readonly runnerId: string;
      readonly label: string;
      readonly status: "wiped" | "waiting to connect";
    }[]
  >([]);
  const [offlineComputers, setOfflineComputers] = useState<
    readonly { readonly runnerId: string; readonly label: string }[]
  >([]);
  const [oauthWarnings, setOauthWarnings] = useState<
    readonly {
      readonly accountId: string;
      readonly providerId: string;
      readonly reason: string;
      readonly actionRequired: string;
    }[]
  >([]);
  const [busy, setBusy] = useState(false);
  const enforcementOn =
    typeof process !== "undefined" &&
    (process.env.NEXT_PUBLIC_CLAWQL_PANGUARD_ENFORCEMENT === "1" ||
      process.env.NEXT_PUBLIC_CLAWQL_AI_ENFORCEMENT === "1");

  return (
    <div className="space-y-4" data-testid="settings-advanced">
      <section
        className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
        data-testid="settings-agent-chat-require-org-vault"
      >
        <h2 className="text-sm font-semibold text-slate-900">Agent Chat credentials</h2>
        <p className="mt-1 text-sm text-slate-500">
          When enabled, a key-based coding agent runs only with a key from this org&apos;s provider
          vault / Connections. Server environment keys are never injected and never sent to a remote
          computer. An agent with no vault binding stays unavailable. A self-authenticating agent
          such as Claude Code signs in with its own login; this setting does not cover that login.
        </p>
        <label className="mt-4 flex items-start gap-3 text-sm text-slate-800">
          <input
            type="checkbox"
            className="mt-1"
            data-testid="settings-require-org-vault"
            checked={requireOrgVault}
            disabled={readOnly || saveBusy}
            onChange={(event) => {
              const next = event.target.checked;
              onRequireOrgVaultChange(next);
              void onSaveRequireOrgVault(next);
            }}
          />
          <span>
            Require org vault for Agent Chat model credentials
            <span className="mt-0.5 block text-xs text-slate-500">
              Fail closed unless the agent has an org vault key. Claude Code keeps its own login.
            </span>
          </span>
        </label>
        {saveMessage ? (
          <p className="mt-2 text-sm text-emerald-700" data-testid="settings-require-org-vault-ok">
            {saveMessage}
          </p>
        ) : null}
        {saveError ? (
          <p
            className="mt-2 text-sm text-destructive"
            data-testid="settings-require-org-vault-error"
          >
            {saveError}
          </p>
        ) : null}
        <p className="mt-4 text-sm text-slate-600">
          Org admins can import model keys from a Connect-compatible secrets manager on the{" "}
          <Link
            href="/secrets"
            className="underline underline-offset-2"
            data-testid="settings-secrets-link"
          >
            Secrets
          </Link>{" "}
          page. Imported values stay write-only.
        </p>
      </section>

      <section
        className={cn(
          "rounded-xl border p-5 shadow-sm",
          enforcementOn ? "border-emerald-200 bg-emerald-50/60" : "border-amber-300 bg-amber-50"
        )}
        data-testid="settings-ai-enforcement"
      >
        <h2 className="text-sm font-semibold text-slate-900">AI tool-scope enforcement</h2>
        <p className="mt-1 text-sm text-slate-700">
          {enforcementOn ? (
            <>
              Gateway enforcement is marked <strong>on</strong> for this deployment. Tool calls are
              checked against your organization&apos;s policies before they execute.
            </>
          ) : (
            <>
              <strong>Enforcement status:</strong> pre-execute Panguard policy blocking is currently
              off for this deployment, so tool calls may run without blocking policy hooks. Contact
              your workspace administrator to enable blocking policy enforcement on the gateway.
            </>
          )}
        </p>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">Delete the organization</h2>
        <p className="mt-1 text-sm text-slate-500">
          Starts the managed erasure job for {orgName} (API keys → org record → Stripe customer →
          vault notes → identity). Requires a passkey assertion and a sign-in within the last 5
          minutes — before the key prompt. A completion certificate is issued only after every step
          finishes.
        </p>
        {/* Pre-deletion audit notice (approved Dec 26; marked for legal review) */}
        <p
          className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700"
          data-testid="settings-delete-org-audit-notice"
        >
          {ORG_DELETE_AUDIT_RETENTION_NOTICE}
        </p>
        <div
          className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700"
          data-testid="settings-delete-org-kept"
        >
          <p className="font-medium text-slate-900">What stays after you delete {orgName}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {KEPT_AFTER_ORG_DELETE.map((item) => (
              <li key={item.id}>
                <span className="font-medium">{item.title}.</span> {item.detail}
              </li>
            ))}
          </ul>
        </div>
        <div
          className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
          role="note"
          data-testid="settings-delete-org-private-warning"
        >
          <strong>Private member data notice:</strong> Your organization export excludes other
          members&apos; private items (private notes, private threads, private documents, originals,
          and scan page pictures). Ask each member to export their own private items from{" "}
          <span className="font-medium">Settings → Data &amp; privacy → Export my data</span> before
          deleting {orgName}.
        </div>
        <div
          className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
          role="note"
          data-testid="settings-delete-org-computers-warning"
        >
          <strong>Connected computers notice:</strong> Deleting {orgName} sends a wipe command to
          every connected computer. Connected computers will also lose any agent work that was not
          pushed. Push or export any local changes before deleting the organization.
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <AuditExportButton
            readOnly={readOnly}
            testId="settings-export-audit-before-delete"
            label="Export audit log before deleting"
          />
          <Button
            type="button"
            variant="outline"
            disabled={readOnly || busy}
            data-testid="settings-delete-org"
            onClick={() => {
              setBusy(true);
              setMessage(null);
              setComputerStatuses([]);
              setOfflineComputers([]);
              setOauthWarnings([]);
              void (async () => {
                try {
                  const challengeRes = await fetch("/org/delete", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ action: "delete_challenge" }),
                  });
                  const challenged = (await challengeRes.json().catch(() => ({}))) as {
                    options?: Record<string, unknown>;
                    error?: string;
                  };
                  if (!challengeRes.ok || !challenged.options) {
                    setMessage(challenged.error ?? `Delete refused (${challengeRes.status})`);
                    return;
                  }
                  if (typeof window === "undefined" || !window.PublicKeyCredential) {
                    setMessage("WebAuthn is not available in this browser");
                    return;
                  }
                  const { startAuthentication } = await import("@simplewebauthn/browser");
                  const response = await startAuthentication({
                    optionsJSON: challenged.options as unknown as Parameters<
                      typeof startAuthentication
                    >[0]["optionsJSON"],
                  });
                  const res = await fetch("/org/delete", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      approvalProof: { method: "webauthn", response },
                    }),
                  });
                  const body = (await res.json().catch(() => ({}))) as {
                    error?: string;
                    message?: string;
                    deletionCertificate?: string;
                    computers?: readonly {
                      readonly runnerId: string;
                      readonly label: string;
                      readonly status: "wiped" | "waiting to connect";
                    }[];
                    offlineComputersNotifiedOnReconnect?: readonly {
                      readonly runnerId: string;
                      readonly label: string;
                    }[];
                    upstreamRevocationWarnings?: readonly {
                      readonly accountId: string;
                      readonly providerId: string;
                      readonly reason: string;
                      readonly actionRequired: string;
                    }[];
                  };
                  if (!res.ok) {
                    setMessage(body.error ?? `Delete refused (${res.status})`);
                    return;
                  }
                  setComputerStatuses(Array.isArray(body.computers) ? body.computers : []);
                  setOfflineComputers(
                    Array.isArray(body.offlineComputersNotifiedOnReconnect)
                      ? body.offlineComputersNotifiedOnReconnect
                      : []
                  );
                  setOauthWarnings(
                    Array.isArray(body.upstreamRevocationWarnings)
                      ? body.upstreamRevocationWarnings
                      : []
                  );
                  setMessage(
                    body.deletionCertificate
                      ? (body.message ?? "Deletion complete")
                      : (body.message ?? "Deletion requested")
                  );
                } catch (err) {
                  setMessage(err instanceof Error ? err.message : "Delete failed");
                } finally {
                  setBusy(false);
                }
              })();
            }}
          >
            Delete organization
          </Button>
          {message ? (
            <p className="text-sm text-slate-700" data-testid="settings-delete-org-message">
              {message}
            </p>
          ) : null}
        </div>
        {computerStatuses.length > 0 ? (
          <div
            className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900"
            role="status"
            data-testid="settings-delete-org-computers-status"
          >
            <p className="font-medium">Connected computer wipe status:</p>
            <ul className="mt-1 list-disc pl-5">
              {computerStatuses.map((computer) => (
                <li key={computer.runnerId}>
                  <span className="font-medium">{computer.label}</span> — {computer.status}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {offlineComputers.length > 0 ? (
          <div
            className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
            role="status"
            data-testid="settings-delete-org-offline-computers"
          >
            <p className="font-medium">
              Offline computers will remove their local copies when they next connect:
            </p>
            <ul className="mt-1 list-disc pl-5">
              {offlineComputers.map((computer) => (
                <li key={computer.runnerId}>{computer.label}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {oauthWarnings.length > 0 ? (
          <div
            className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
            role="status"
            data-testid="settings-delete-org-oauth-warnings"
          >
            <p className="font-medium">
              Local tokens were deleted, but some connected providers require manual revocation:
            </p>
            <ul className="mt-1 list-disc pl-5">
              {oauthWarnings.map((warning) => (
                <li key={`${warning.providerId}:${warning.accountId}`}>
                  <span className="font-medium">{warning.providerId}</span>:{" "}
                  {warning.actionRequired}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function AuditExportButton({
  readOnly = false,
  testId,
  label,
}: {
  readOnly?: boolean;
  testId: string;
  label: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={readOnly || busy}
        data-testid={testId}
        onClick={() => {
          setBusy(true);
          setStatus(null);
          void (async () => {
            try {
              const res = await fetch("/org/audit/export", { method: "GET" });
              if (!res.ok) {
                const body = (await res.json().catch(() => ({}))) as {
                  detail?: string;
                  error?: string;
                };
                setStatus(body.detail ?? body.error ?? `Audit export refused (${res.status})`);
                return;
              }
              const blob = await res.blob();
              const disposition = res.headers.get("content-disposition") ?? "";
              const match = /filename="([^"]+)"/.exec(disposition);
              const filename = match?.[1] ?? "clawql-audit-export.zip";
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = filename;
              a.rel = "noopener";
              document.body.appendChild(a);
              a.click();
              a.remove();
              URL.revokeObjectURL(url);
              setStatus("Audit log exported");
            } catch (err) {
              setStatus(err instanceof Error ? err.message : "Audit export failed");
            } finally {
              setBusy(false);
            }
          })();
        }}
      >
        {busy ? "Exporting…" : label}
      </Button>
      {status ? (
        <span className="text-xs text-slate-600" data-testid={`${testId}-status`}>
          {status}
        </span>
      ) : null}
    </div>
  );
}

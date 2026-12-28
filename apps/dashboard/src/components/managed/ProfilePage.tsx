"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import { Button } from "@/components/ui/button";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import {
  enrollManagedPasskey,
  listManagedSecurityKeys,
  revokeManagedPasskey,
} from "@/lib/managed/enroll-passkey.client";

type ProfileKey = {
  id?: string;
  name: string;
  badge: string;
  detail: string;
  ok: boolean;
};

type ProfileSession = {
  id: string;
  device: string;
  path: string;
  ended: boolean;
  lastActiveAt?: string;
  current?: boolean;
};

function formatLastSeen(iso: string | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (deltaSec < 60) return "Last seen just now";
  if (deltaSec < 3600) {
    const m = Math.floor(deltaSec / 60);
    return `Last seen ${m}m ago`;
  }
  if (deltaSec < 86400) {
    const h = Math.floor(deltaSec / 3600);
    return `Last seen ${h}h ago`;
  }
  const d = Math.floor(deltaSec / 86400);
  return `Last seen ${d}d ago`;
}

export function ProfilePage() {
  const session = useManagedSession();
  const router = useRouter();
  const [keys, setKeys] = useState<ProfileKey[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [keysLoadError, setKeysLoadError] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(true);
  const [returnPath, setReturnPath] = useState("/home");
  const [sessions, setSessions] = useState<ProfileSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [endOthersBusy, setEndOthersBusy] = useState(false);
  const [addKeyBusy, setAddKeyBusy] = useState(false);
  const [addKeyError, setAddKeyError] = useState<string | null>(null);
  const [revokeBusyId, setRevokeBusyId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [keysReloadTick, setKeysReloadTick] = useState(0);

  const loadKeys = useCallback(() => {
    setKeysLoading(true);
    setKeysLoadError(null);
    setKeysReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Production path first — live enrollments from /api/managed/security-keys.
        const managed = await listManagedSecurityKeys();
        if (!cancelled) {
          setKeys(
            managed.map((k) => ({
              id: k.id,
              name: k.label,
              badge: k.canApprove ? "Can approve" : "Sign-in only",
              detail: "Passkey (WebAuthn).",
              ok: k.canApprove,
            }))
          );
        }
      } catch (err) {
        if (!cancelled) {
          setKeys([]);
          setKeysLoadError(
            formatActionableError(
              "Could not load your security keys.",
              err,
              "Check your connection and try again."
            )
          );
        }
      } finally {
        if (!cancelled) setKeysLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [keysReloadTick, session.displayName]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/session/enforce", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ person: session.displayName || "Dana Reyes" }),
        });
        if (cancelled) return;
        // Ended / revoked device sessions fail closed with 401.
        if (res.status === 401) {
          setSignedIn(false);
          return;
        }
        if (!res.ok) return;
        const body = (await res.json()) as {
          signedIn?: boolean;
          returnPath?: string;
          sessions?: ProfileSession[];
        };
        if (cancelled) return;
        setSignedIn(body.signedIn !== false);
        setReturnPath(body.returnPath ?? "/home");
        if (body.sessions) setSessions(body.sessions);
      } catch {
        /* leave defaults */
      } finally {
        if (!cancelled) setSessionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.displayName]);

  return (
    <PageChrome crumbs={["Your profile"]} title={session.displayName} description="">
      {!signedIn ? (
        <div
          className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          data-testid="profile-signed-out"
          data-return-path={returnPath}
        >
          Signed out. After you sign in again you&apos;ll return to{" "}
          <span className="font-mono" data-testid="profile-return-path">
            {returnPath}
          </span>
          .
        </div>
      ) : null}
      <div className="-mt-2 mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="flex size-14 items-center justify-center rounded-full bg-slate-900 text-lg font-semibold text-white">
            {session.initials}
          </span>
          <div>
            <p className="text-sm text-slate-600">
              {session.email}, {session.role} in Engineering and Legal
            </p>
            <p className="text-xs text-slate-500">
              Name and email come from Okta and update there.
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          data-testid="profile-sign-out"
          onClick={() => {
            void (async () => {
              // Auth-only: Content-Type required by /api/auth CSRF guard. E2E keys / session
              // enforce routes remain owned by #1699 and are unchanged here.
              await fetch("/api/auth/logout", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
              }).catch(() => undefined);
              router.replace("/login");
              router.refresh();
            })();
          }}
        >
          Sign out
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_18rem]">
        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Your security keys</h2>
              <Button
                type="button"
                size="sm"
                data-testid="profile-add-key"
                disabled={addKeyBusy}
                onClick={() => {
                  setAddKeyError(null);
                  setAddKeyBusy(true);
                  void (async () => {
                    try {
                      const label = `Security key ${new Date().toLocaleDateString()}`;
                      const enrolled = await enrollManagedPasskey({ label });
                      const row: ProfileKey = {
                        id: enrolled.id,
                        name: enrolled.label,
                        badge: enrolled.canApprove ? "Can approve" : "Sign-in only",
                        detail: "Passkey (WebAuthn).",
                        ok: enrolled.canApprove,
                      };
                      setKeys((prev) => [
                        row,
                        ...prev.filter((k) => k.id !== row.id && k.name !== row.name),
                      ]);
                    } catch (err) {
                      setAddKeyError(err instanceof Error ? err.message : "Could not add key");
                    } finally {
                      setAddKeyBusy(false);
                    }
                  })();
                }}
              >
                {addKeyBusy ? "Waiting for key…" : "Add a key"}
              </Button>
            </div>
            {keysLoadError ? (
              <PageErrorState
                title="Could not load security keys"
                detail={keysLoadError}
                nextStep="Check your connection and try again."
                onRetry={loadKeys}
                testId="profile-keys-error"
                className="mt-3"
              />
            ) : null}
            {addKeyError ? (
              <p
                className="mt-2 text-sm text-red-600"
                data-testid="profile-add-key-error"
                role="alert"
              >
                {formatActionableError(
                  "Could not add security key.",
                  addKeyError,
                  "Sign in again if your session is older than 5 minutes, then try again."
                )}
              </p>
            ) : null}
            {revokeError ? (
              <p
                className="mt-2 text-sm text-red-600"
                data-testid="profile-revoke-key-error"
                role="alert"
              >
                {formatActionableError(
                  "Could not remove security key.",
                  revokeError,
                  "Confirm with a different passkey or fresh sign-in and try again."
                )}
              </p>
            ) : null}
            <p className="mt-1 text-sm text-slate-500">
              {keys.filter((k) => k.ok).length >= 2
                ? "You meet the org rule: two keys that can approve."
                : "Add two passkeys that can approve before removing a key."}
            </p>
            {keysLoading ? (
              <PageLoadingState
                label="Loading security keys…"
                testId="profile-keys-loading"
                className="mt-3"
              />
            ) : keys.length === 0 ? (
              <p className="mt-3 text-sm text-slate-600" data-testid="profile-keys-empty">
                No passkeys yet. Add a key after a fresh sign-in.
              </p>
            ) : null}
            <ul className="mt-4 space-y-3" data-testid="profile-security-keys">
              {keys.map((key) => (
                <li
                  key={key.id ?? key.name}
                  className="rounded-lg border border-slate-200 px-3 py-3"
                  data-testid="profile-security-key"
                  data-key-label={key.name}
                  data-key-badge={key.badge}
                  data-key-id={key.id}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-slate-900">{key.name}</p>
                      <span
                        className={
                          key.ok
                            ? "mt-1 inline-block rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800"
                            : "mt-1 inline-block rounded-md bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700"
                        }
                      >
                        {key.badge}
                      </span>
                      <p className="mt-1 text-xs text-slate-500">{key.detail}</p>
                    </div>
                    <div className="flex gap-2 text-xs">
                      {key.id ? (
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center text-sky-700 hover:underline disabled:cursor-not-allowed disabled:text-slate-400"
                          data-testid="profile-revoke-key"
                          disabled={revokeBusyId !== null}
                          onClick={() => {
                            const credentialId = key.id!;
                            setRevokeError(null);
                            setRevokeBusyId(credentialId);
                            void (async () => {
                              try {
                                const confirmed = window.confirm(
                                  `Remove "${key.name}"? Confirm with a different passkey (or a fresh sign-in). If you only have two approver keys, add a replacement first, then remove the lost one.`
                                );
                                if (!confirmed) return;
                                await revokeManagedPasskey({ credentialId });
                                setKeys((prev) =>
                                  prev.filter((k) => k.id !== credentialId && k.name !== key.name)
                                );
                              } catch (err) {
                                setRevokeError(
                                  err instanceof Error ? err.message : "Could not remove key"
                                );
                              } finally {
                                setRevokeBusyId(null);
                              }
                            })();
                          }}
                        >
                          {revokeBusyId === key.id ? "Removing…" : "Remove"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Where you&apos;re signed in</h2>
            <ul className="mt-3 space-y-2 text-sm" data-testid="profile-sessions">
              {sessionsLoading ? (
                <li className="text-slate-500" data-testid="profile-sessions-loading">
                  Loading signed-in devices…
                </li>
              ) : sessions.length === 0 ? (
                <li className="text-slate-500" data-testid="profile-sessions-empty">
                  No signed-in devices yet.
                </li>
              ) : null}
              {sessions.map((s) => {
                const isCurrent = Boolean(s.current);
                return (
                  <li
                    key={s.id}
                    className="flex justify-between gap-2"
                    data-testid="profile-session"
                    data-session-ended={s.ended ? "true" : "false"}
                    data-session-device={s.device}
                    data-session-current={isCurrent ? "true" : "false"}
                  >
                    <span className={s.ended ? "text-slate-600 line-through" : undefined}>
                      <span className="block">{s.device}</span>
                      {!s.ended && s.lastActiveAt ? (
                        <span className="mt-0.5 block text-xs font-normal text-slate-500">
                          {formatLastSeen(s.lastActiveAt)}
                        </span>
                      ) : null}
                    </span>
                    {isCurrent && !s.ended ? (
                      <span className="shrink-0 text-xs text-slate-500">This device</span>
                    ) : s.ended ? (
                      <span className="shrink-0 text-xs text-slate-500">Signed out</span>
                    ) : (
                      <span className="shrink-0 text-xs text-slate-500">Other device</span>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="mt-3 text-xs text-slate-500">
              Our identity provider cannot revoke a single device session. Signing out other devices
              ends every session except this one.
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-3 w-full"
              size="sm"
              data-testid="profile-sign-out-everywhere-else"
              disabled={endOthersBusy || !signedIn}
              onClick={() => {
                setEndOthersBusy(true);
                void (async () => {
                  try {
                    const res = await fetch("/session/end-others", {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ person: session.displayName || "Dana Reyes" }),
                    });
                    if (!res.ok) return;
                    const body = (await res.json()) as {
                      signedIn?: boolean;
                      sessions?: ProfileSession[];
                    };
                    setSignedIn(body.signedIn !== false);
                    if (body.sessions) setSessions(body.sessions);
                  } finally {
                    setEndOthersBusy(false);
                  }
                })();
              }}
            >
              Sign out everywhere else
            </Button>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Your personal accounts</h2>
            <p className="mt-2 text-sm text-slate-700">
              GitHub, danareyes{" "}
              <span className="rounded-md bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                Private to you
              </span>
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Only you see results from personal accounts. They stay out of org memory and shared
              audit content.
            </p>
            <Link
              href="/connections"
              className="mt-2 inline-block text-xs text-sky-700 hover:underline"
            >
              Manage in Connections & keys
            </Link>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Preferences</h2>
            <Link href="/audit" className="mt-3 inline-block text-xs text-sky-700 hover:underline">
              Your activity in the audit log
            </Link>
          </section>
        </div>
      </div>
    </PageChrome>
  );
}

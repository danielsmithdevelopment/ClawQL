"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";

import { OfflineBanner, formatActionableError } from "@/components/managed/PageState";
import { Button } from "@/components/ui/button";

export function ResetPasswordForm({ supabaseConfigured }: { supabaseConfigured: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    void fetch("/session", { cache: "no-store" })
      .then((res) => setSignedIn(res.ok))
      .catch(() => setSignedIn(false));
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    setPending(true);
    try {
      const res = await fetch("/api/auth/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) {
        throw new Error(body.error || `Reset failed (${res.status})`);
      }
      setMessage(body.message || "If that email is registered, we sent a reset link.");
    } catch (err) {
      setError(
        formatActionableError(
          "Could not send password reset link.",
          err,
          "Check your email address and connection, then try again."
        )
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      className="flex min-h-dvh flex-col overflow-x-hidden bg-[var(--cloud-canvas)] text-foreground"
      data-testid="reset-page"
    >
      <OfflineBanner />
      <main
        id="main-content"
        className="flex flex-1 flex-col items-center justify-center px-4 py-8"
      >
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex items-center gap-2">
            <img
              src="/brand/clawql-wordmark-light.png"
              srcSet="/brand/clawql-wordmark-light.png 1x, /brand/clawql-wordmark-light@2x.png 2x"
              alt="Ontologiql"
              width={426}
              height={105}
              className="managed-wordmark-light h-7 w-auto"
            />
            <img
              src="/brand/clawql-wordmark-dark.png"
              srcSet="/brand/clawql-wordmark-dark.png 1x, /brand/clawql-wordmark-dark@2x.png 2x"
              alt="Ontologiql"
              width={426}
              height={105}
              className="managed-wordmark-dark h-7 w-auto"
            />
            <span className="text-sm text-slate-500">Cloud</span>
          </div>
          <h1 className="mt-1 text-xl font-semibold text-slate-900">Reset password</h1>
          <p className="mt-1 text-sm text-slate-600">
            We&apos;ll email a link to choose a new password.
          </p>

          {!supabaseConfigured ? (
            <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              Sign-in is not configured for this workspace yet. Contact your workspace administrator
              to finish authentication setup.
            </p>
          ) : null}

          {error ? (
            <p
              className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {message ? (
            <p className="mt-4 text-sm text-emerald-700" data-testid="reset-sent">
              {message}
            </p>
          ) : null}

          {signedIn ? (
            <form
              className="mt-5 space-y-3"
              data-testid="reset-new-password-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setError(null);
                setMessage(null);
                setPending(true);
                try {
                  const res = await fetch("/api/auth/password", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ password }),
                  });
                  const body = (await res.json().catch(() => ({}))) as { error?: string };
                  if (!res.ok) {
                    throw new Error(body.error || `Password update failed (${res.status})`);
                  }
                  setMessage("Password updated. You can sign in with the new password.");
                } catch (err) {
                  setError(
                    formatActionableError(
                      "Could not update your password.",
                      err,
                      "Check that your password is at least 8 characters and try again."
                    )
                  );
                } finally {
                  setPending(false);
                }
              }}
            >
              <label className="block text-sm">
                <span className="text-slate-700">New password</span>
                <input
                  type="password"
                  name="new-password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  value={password}
                  onChange={(ev) => setPassword(ev.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-slate-900"
                  data-testid="reset-new-password"
                />
              </label>
              <Button type="submit" className="w-full" disabled={!supabaseConfigured || pending}>
                {pending ? "Saving…" : "Save new password"}
              </Button>
            </form>
          ) : null}

          <form onSubmit={onSubmit} className="mt-5 space-y-3" data-testid="reset-form">
            <label className="block text-sm">
              <span className="text-slate-700">Email</span>
              <input
                type="email"
                name="email"
                autoComplete="email"
                required
                value={email}
                onChange={(ev) => setEmail(ev.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-slate-900"
                data-testid="reset-email"
              />
            </label>
            <Button
              type="submit"
              className="w-full"
              disabled={!supabaseConfigured || pending}
              data-testid="reset-submit"
            >
              {pending ? "Sending…" : "Send reset link"}
            </Button>
          </form>

          <p className="mt-4 text-center text-sm text-slate-600">
            <Link
              href="/login"
              className="inline-flex min-h-11 items-center text-sky-700 hover:underline"
            >
              Back to sign in
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

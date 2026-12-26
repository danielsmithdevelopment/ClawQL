"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";

import { LoginLogoAnimation } from "@/components/managed/LoginLogoAnimation";
import { Button } from "@/components/ui/button";
import {
  isManagedHomePath,
  prefetchManagedHome,
  waitForManagedHomePrefetch,
} from "@/lib/managed/home-prefetch";
import { managedFetch } from "@/lib/managed/managed-fetch";

export function LoginForm({
  supabaseConfigured,
  ssoProviders,
}: {
  supabaseConfigured: boolean;
  ssoProviders: { id: string; label: string }[];
}) {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get("next") || "/";
  const urlError = params.get("error");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(urlError);
  const [magicMessage, setMagicMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [leavingTo, setLeavingTo] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);
    try {
      const res = await managedFetch("/api/auth/login", {
        method: "POST",
        redirectOn401: false,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, next }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; next?: string };
      if (!res.ok) {
        throw new Error(body.error || `Sign-in failed (${res.status})`);
      }
      // Prefer server-sanitized `next` only (never the raw query param).
      const dest = body.next || "/agent-chat";
      if (isManagedHomePath(dest)) prefetchManagedHome();
      router.prefetch(dest);
      setLeavingTo(dest);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
      setPending(false);
    }
  }

  return (
    <div
      className="flex min-h-dvh flex-col items-center justify-center bg-[var(--cloud-canvas)] px-4"
      data-testid="login-page"
    >
      {leavingTo ? (
        <LoginLogoAnimation
          onDone={() => {
            void (async () => {
              if (isManagedHomePath(leavingTo)) await waitForManagedHomePrefetch();
              router.replace(leavingTo);
              router.refresh();
            })();
          }}
        />
      ) : null}
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex items-center gap-2">
          <img
            src="/brand/clawql-wordmark-light.png"
            srcSet="/brand/clawql-wordmark-light.png 1x, /brand/clawql-wordmark-light@2x.png 2x"
            alt="Ontologiql"
            width={117}
            height={40}
            className="h-7 w-auto"
          />
          <span className="text-sm text-slate-500">Cloud</span>
        </div>
        <h1 className="mt-1 text-xl font-semibold text-slate-900">Sign in</h1>
        <p className="mt-1 text-sm text-slate-600">
          Use your work email or company single sign-on.
        </p>

        {!supabaseConfigured ? (
          <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
            Supabase Auth is not configured on this deploy. Set{" "}
            <code className="font-mono text-xs">NEXT_PUBLIC_SUPABASE_URL</code> and{" "}
            <code className="font-mono text-xs">NEXT_PUBLIC_SUPABASE_ANON_KEY</code>.
          </p>
        ) : null}

        {error ? (
          <p className="mt-4 text-sm text-red-600" data-testid="login-error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="mt-5 space-y-2">
          {ssoProviders.map((p) => {
            const q = new URLSearchParams({ provider: p.id, next });
            const href = `/api/auth/sso?${q.toString()}`;
            return supabaseConfigured && !pending ? (
              <a
                key={p.id}
                href={href}
                data-testid={`login-sso-${p.id}`}
                className="inline-flex h-8 w-full items-center justify-center rounded-lg border border-border bg-background px-2.5 text-sm font-medium hover:bg-muted"
              >
                Continue with {p.label}
              </a>
            ) : (
              <Button
                key={p.id}
                type="button"
                variant="outline"
                className="w-full"
                disabled
                data-testid={`login-sso-${p.id}`}
              >
                Continue with {p.label}
              </Button>
            );
          })}
        </div>

        <div className="my-5 flex items-center gap-3 text-xs text-slate-400">
          <span className="h-px flex-1 bg-slate-200" />
          or email
          <span className="h-px flex-1 bg-slate-200" />
        </div>

        <form onSubmit={onSubmit} className="space-y-3" data-testid="login-form">
          <label className="block text-sm">
            <span className="text-slate-700">Email</span>
            <input
              type="email"
              name="email"
              autoComplete="username"
              required
              value={email}
              onChange={(ev) => setEmail(ev.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-slate-900"
              data-testid="login-email"
            />
          </label>
          <label className="block text-sm">
            <span className="text-slate-700">Password</span>
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              required
              minLength={8}
              value={password}
              onChange={(ev) => setPassword(ev.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-slate-900"
              data-testid="login-password"
            />
          </label>
          <Button
            type="submit"
            className="w-full"
            disabled={!supabaseConfigured || pending}
            data-testid="login-submit"
          >
            {pending ? "Signing in…" : "Sign in"}
          </Button>
        </form>

        {magicMessage ? (
          <p className="mt-3 text-sm text-emerald-700" data-testid="login-magic-sent">
            {magicMessage}
          </p>
        ) : null}

        <button
          type="button"
          className="mt-3 w-full text-sm text-sky-700 hover:underline disabled:opacity-50"
          data-testid="login-magic"
          disabled={!supabaseConfigured || pending || !email}
          onClick={async () => {
            setError(null);
            setMagicMessage(null);
            setPending(true);
            try {
              const res = await managedFetch("/api/auth/magic", {
                method: "POST",
                redirectOn401: false,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email, next }),
              });
              const body = (await res.json().catch(() => ({}))) as {
                error?: string;
                message?: string;
              };
              if (!res.ok) {
                throw new Error(body.error || `Could not send sign-in link (${res.status})`);
              }
              setMagicMessage(
                body.message || "If that email is registered, we sent a sign-in link."
              );
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not send sign-in link");
            } finally {
              setPending(false);
            }
          }}
        >
          Email me a sign-in link
        </button>

        <p className="mt-4 text-center text-sm text-slate-600">
          <Link
            href="/auth/reset"
            className="text-sky-700 hover:underline"
            data-testid="login-forgot"
          >
            Forgot password?
          </Link>
        </p>
      </div>
    </div>
  );
}

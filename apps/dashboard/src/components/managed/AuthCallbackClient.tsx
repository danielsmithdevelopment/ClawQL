"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { LoginLogoAnimation } from "@/components/managed/LoginLogoAnimation";
import {
  isManagedHomePath,
  prefetchManagedHome,
  waitForManagedHomePrefetch,
} from "@/lib/managed/home-prefetch";

/**
 * When Supabase redirects with `#access_token=…` (implicit) or bare `/auth/callback`,
 * persist tokens via `/api/auth/session` then continue to `next`.
 */
export function AuthCallbackClient() {
  const router = useRouter();
  const params = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [leavingTo, setLeavingTo] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next = params.get("next") || "/";
      const hash = typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : "";
      const hashParams = new URLSearchParams(hash);
      const accessToken = hashParams.get("access_token") ?? params.get("access_token") ?? "";
      const refreshToken =
        hashParams.get("refresh_token") ?? params.get("refresh_token") ?? undefined;
      if (!accessToken) {
        // Server route should have handled ?code= — if we are here with no token, bounce.
        if (!cancelled)
          router.replace(`/login?error=${encodeURIComponent("No session in callback")}`);
        return;
      }

      try {
        const res = await fetch("/api/auth/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accessToken,
            refreshToken,
            next,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string; next?: string };
        if (!res.ok) {
          throw new Error(body.error || `Session persist failed (${res.status})`);
        }
        if (!cancelled) {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
          // Prefer server-sanitized `next` only (never the raw query / hash param).
          const dest = body.next || "/agent-chat";
          if (isManagedHomePath(dest)) prefetchManagedHome();
          router.prefetch(dest);
          setLeavingTo(dest);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Callback failed");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params, router]);

  if (leavingTo) {
    return (
      <LoginLogoAnimation
        onDone={() => {
          void (async () => {
            if (isManagedHomePath(leavingTo)) await waitForManagedHomePrefetch();
            router.replace(leavingTo);
          })();
        }}
      />
    );
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[var(--cloud-canvas)] px-4">
      <p className="text-sm text-slate-600" data-testid="auth-callback-status">
        {error ? error : "Finishing sign-in…"}
      </p>
    </div>
  );
}

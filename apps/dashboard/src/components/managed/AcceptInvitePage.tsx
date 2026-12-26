"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";

import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { Button } from "@/components/ui/button";
import { acceptManagedTeamInvite } from "@/lib/managed/client";

export function AcceptInvitePage() {
  const session = useManagedSession();
  const params = useSearchParams();
  const router = useRouter();
  const token = params.get("token")?.trim() ?? "";
  const inviteId = params.get("invite_id")?.trim() || undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ orgId: string; role: string } | null>(null);

  const signedIn = Boolean(session.userId && session.email);

  async function onAccept() {
    if (!token) {
      setError("Missing invite token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await acceptManagedTeamInvite({ token, inviteId });
      setDone({ orgId: res.orgId, role: res.role });
      window.setTimeout(() => router.push("/team"), 1200);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-6 px-4 py-12">
      <div>
        <img
          src="/brand/clawql-wordmark-light.png"
          srcSet="/brand/clawql-wordmark-light.png 1x, /brand/clawql-wordmark-light@2x.png 2x"
          alt="Ontologiql"
          width={117}
          height={40}
          className="h-7 w-auto"
        />
        <h1 className="mt-1 text-2xl font-semibold text-slate-900">Accept team invite</h1>
        <p className="mt-2 text-sm text-slate-600">
          Sign in with the email address that received the invite, then accept. Invites expire
          within 7 days and can only be used once.
        </p>
      </div>

      {!token ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          This page needs an invite link with a token.
        </p>
      ) : null}

      {!signedIn ? (
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <p className="text-sm text-slate-700">You need to sign in before accepting.</p>
          <Link
            href={`/login?next=${encodeURIComponent(
              `/invite?token=${encodeURIComponent(token)}${inviteId ? `&invite_id=${encodeURIComponent(inviteId)}` : ""}`
            )}`}
            className="mt-3 inline-flex text-sm font-medium text-sky-700 hover:underline"
          >
            Sign in
          </Link>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <p className="text-sm text-slate-700">
            Signed in as <span className="font-medium">{session.email}</span>
          </p>
          {done ? (
            <p className="mt-3 text-sm text-emerald-800">
              Joined {done.orgId} as {done.role}. Opening Team…
            </p>
          ) : (
            <Button
              type="button"
              className="mt-4"
              disabled={busy || !token}
              onClick={() => void onAccept()}
              data-testid="invite-accept"
            >
              {busy ? "Accepting…" : "Accept invite"}
            </Button>
          )}
          {error ? (
            <p className="mt-3 text-sm text-rose-700" data-testid="invite-accept-error">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

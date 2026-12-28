"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";

/** What a signed-in person sees when no organization lists them. */
export function NoOrganizationPage({ email }: { email: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <main
      id="main-content"
      className="flex min-h-dvh items-center justify-center bg-[var(--cloud-canvas)] px-4 py-8 text-foreground"
      data-testid="no-organization"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">You are not in an organization yet</h1>
        <p className="mt-2 text-sm text-slate-600">
          You are signed in as <span className="font-medium text-slate-900">{email}</span>, but no
          organization has this account as a member.
        </p>
        <p className="mt-2 text-sm text-slate-600">
          Ask an admin of your organization to invite this email address, then open the link in the
          invite. If you use a different address for work, sign out and sign in with that one.
        </p>
        <Button
          type="button"
          variant="outline"
          className="mt-5 w-full"
          disabled={busy}
          data-testid="no-organization-sign-out"
          onClick={() => {
            setBusy(true);
            void fetch("/api/auth/logout", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            })
              .catch(() => undefined)
              .then(() => {
                router.replace("/login");
                router.refresh();
              });
          }}
        >
          {busy ? "Signing out…" : "Sign out"}
        </Button>
      </div>
    </main>
  );
}

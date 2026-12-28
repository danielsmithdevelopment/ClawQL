"use client";

import { Button } from "@/components/ui/button";

/** Shown instead of the console to someone whose sign-in still names a deleted organization. */
export function DeletedOrgPage({ orgName }: { orgName: string }) {
  return (
    <main
      className="flex h-dvh flex-col items-center justify-center gap-4 px-6 text-center"
      data-testid="org-deleted"
    >
      <h1 className="text-lg font-semibold text-slate-900">{orgName} was deleted</h1>
      <p className="max-w-md text-sm text-slate-600">
        An admin deleted this organization, so there is nothing here to open. To join another
        organization, sign out and use its invite link.
      </p>
      <Button
        type="button"
        data-testid="org-deleted-sign-out"
        onClick={() => {
          void fetch("/api/auth/logout", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          }).finally(() => window.location.replace("/login"));
        }}
      >
        Sign out
      </Button>
    </main>
  );
}

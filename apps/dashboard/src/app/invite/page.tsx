import type { Metadata } from "next";
import { Suspense } from "react";

import { AcceptInvitePage } from "@/components/managed/AcceptInvitePage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

/** Keep invite tokens in the query string out of Referer on outgoing navigations. */
export const metadata: Metadata = {
  referrer: "no-referrer",
};

export default function InvitePage() {
  requireManagedConsole();
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center">
          <p className="text-sm text-slate-600">Loading invite…</p>
        </div>
      }
    >
      <AcceptInvitePage />
    </Suspense>
  );
}

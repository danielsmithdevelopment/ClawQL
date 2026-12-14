import { Suspense } from "react";

import { AcceptInvitePage } from "@/components/managed/AcceptInvitePage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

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

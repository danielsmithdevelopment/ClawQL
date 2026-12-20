import type { Metadata } from "next";
import { Suspense } from "react";

import { AgentChatGuestPage } from "@/components/managed/AgentChatGuestPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

/** Keep guest tokens in the query string out of Referer on outgoing navigations. */
export const metadata: Metadata = {
  referrer: "no-referrer",
};

export default function AgentChatGuestRoute() {
  requireManagedConsole();
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center">
          <p className="text-sm text-slate-600">Loading guest view…</p>
        </div>
      }
    >
      <AgentChatGuestPage />
    </Suspense>
  );
}

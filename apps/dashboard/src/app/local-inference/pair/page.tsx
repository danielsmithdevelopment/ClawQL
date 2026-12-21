import { Suspense } from "react";

import { LocalInferencePairPage } from "@/components/managed/LocalInferencePairPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function LocalInferencePairRoute() {
  requireManagedConsole();
  return (
    <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">Reading the pairing token…</p>}>
      <LocalInferencePairPage />
    </Suspense>
  );
}

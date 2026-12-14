import { Suspense } from "react";

import { ReviewPage } from "@/components/managed/ReviewPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function ReviewPageRoute() {
  requireManagedConsole();
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading review…</div>}>
      <ReviewPage />
    </Suspense>
  );
}

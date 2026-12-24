"use client";

import { PageChrome } from "@/components/managed/PageChrome";

export function UnavailableLaunchPage({ title }: { title: string }) {
  return (
    <PageChrome crumbs={[title]} title={title} description="">
      <p
        className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
        data-testid="launch-page-unavailable"
      >
        This page is not available
      </p>
    </PageChrome>
  );
}

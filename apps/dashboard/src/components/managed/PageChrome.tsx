"use client";

import { PRODUCT_LIVE_DOCS_ORIGIN } from "clawql-core/product-identity";
import Link from "next/link";
import type { ReactNode } from "react";

import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { cn } from "@/lib/utils";

export function PageChrome({
  crumbs,
  title,
  description,
  actions,
  children,
  className,
  headerClassName,
  fill = false,
}: {
  crumbs: readonly string[];
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  headerClassName?: string;
  fill?: boolean;
}) {
  const session = useManagedSession();
  const trail = crumbs[0] === session.orgName ? crumbs : [session.orgName, ...crumbs];

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        fill ? "overflow-hidden" : "overflow-y-auto",
        className
      )}
    >
      <header
        className={cn("shrink-0 px-4 sm:px-8", fill ? "pt-4 pb-3" : "pt-5 pb-4", headerClassName)}
      >
        <div className="mb-4 flex items-center justify-between gap-4">
          <p className="text-xs text-slate-500">{trail.join(" / ")}</p>
          <Link
            href={PRODUCT_LIVE_DOCS_ORIGIN}
            className="text-sm text-slate-600 underline-offset-2 hover:text-slate-900 hover:underline"
            target="_blank"
            rel="noreferrer"
          >
            Docs
          </Link>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-3xl">
            <h1
              className={cn(
                "font-heading font-semibold tracking-tight text-slate-900",
                fill ? "text-2xl" : "text-3xl"
              )}
            >
              {title}
            </h1>
            {description ? (
              <p className="mt-2 text-[15px] leading-relaxed text-slate-600">{description}</p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
      </header>
      <div className={cn("flex min-h-0 flex-1 flex-col px-4 sm:px-8", fill ? "pb-4" : "pb-10")}>
        {children}
      </div>
    </div>
  );
}

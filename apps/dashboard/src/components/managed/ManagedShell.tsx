"use client";

import { usePathname } from "next/navigation";
import { useEffect, useId, useState, type ReactNode } from "react";

import { ManagedSessionProvider } from "@/components/managed/ManagedSessionProvider";
import { ManagedSidebar } from "@/components/managed/ManagedSidebar";
import { SupportImpersonationBanner } from "@/components/managed/SupportImpersonationBanner";
import type { ManagedSession } from "@/lib/managed/session";
import { cn } from "@/lib/utils";

export function ManagedShell({
  session,
  children,
}: {
  session: ManagedSession;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [drawer, setDrawer] = useState({ path: pathname, open: false });
  const drawerOpen = drawer.path === pathname && drawer.open;
  const drawerId = useId();

  const setDrawerOpen = (open: boolean) => {
    setDrawer({ path: pathname, open });
  };

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawer({ path: pathname, open: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, pathname]);

  return (
    <ManagedSessionProvider session={session}>
      <div className="flex h-dvh min-h-0 bg-[var(--cloud-canvas)] text-slate-900">
        {drawerOpen ? (
          <button
            type="button"
            className="fixed inset-0 z-40 bg-slate-900/40 md:hidden"
            aria-label="Close menu"
            data-testid="managed-nav-backdrop"
            onClick={() => setDrawerOpen(false)}
          />
        ) : null}
        <div
          id={drawerId}
          className={cn(
            "fixed inset-y-0 left-0 z-50 md:static md:z-auto md:flex",
            drawerOpen ? "flex" : "hidden"
          )}
          data-testid="managed-nav-drawer"
        >
          <ManagedSidebar />
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 md:hidden">
            <button
              type="button"
              className="inline-flex size-10 items-center justify-center rounded-lg border border-slate-200 text-slate-800"
              aria-label={drawerOpen ? "Close menu" : "Open menu"}
              aria-expanded={drawerOpen}
              aria-controls={drawerId}
              data-testid="managed-nav-menu"
              onClick={() => setDrawerOpen(!drawerOpen)}
            >
              <span aria-hidden className="flex flex-col gap-1">
                <span className="block h-0.5 w-4 bg-current" />
                <span className="block h-0.5 w-4 bg-current" />
                <span className="block h-0.5 w-4 bg-current" />
              </span>
            </button>
            <span className="text-sm font-medium text-slate-900">Ontologiql Cloud</span>
          </div>
          <SupportImpersonationBanner />
          {children}
        </div>
      </div>
    </ManagedSessionProvider>
  );
}

/** Pairing is a phone-only destination. Keep the session, drop the console nav. */
export function ManagedBareShell({
  session,
  children,
}: {
  session: ManagedSession;
  children: ReactNode;
}) {
  return (
    <ManagedSessionProvider session={session}>
      <div
        className="flex h-dvh min-h-0 flex-col bg-[var(--cloud-canvas)] text-slate-900"
        data-testid="managed-bare-shell"
      >
        <SupportImpersonationBanner />
        {children}
      </div>
    </ManagedSessionProvider>
  );
}

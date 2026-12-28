"use client";

import { usePathname } from "next/navigation";
import { useId, useRef, useState, type ReactNode } from "react";

import { ManagedSessionProvider } from "@/components/managed/ManagedSessionProvider";
import { ManagedSidebar } from "@/components/managed/ManagedSidebar";
import { OfflineBanner } from "@/components/managed/PageState";
import { SupportImpersonationBanner } from "@/components/managed/SupportImpersonationBanner";
import { useDialogA11y } from "@/components/managed/use-dialog-a11y";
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
  const drawerRef = useRef<HTMLDivElement | null>(null);

  const setDrawerOpen = (open: boolean) => {
    setDrawer({ path: pathname, open });
  };

  useDialogA11y({
    open: drawerOpen,
    onClose: () => setDrawerOpen(false),
    containerRef: drawerRef,
  });

  return (
    <ManagedSessionProvider session={session}>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-slate-900 focus:px-4 focus:text-sm focus:font-medium focus:text-white"
        data-testid="skip-to-main"
      >
        Skip to main content
      </a>
      <div className="flex h-dvh min-h-0 overflow-x-hidden bg-[var(--cloud-canvas)] text-foreground">
        {drawerOpen ? (
          <button
            type="button"
            className="fixed inset-0 z-40 bg-slate-900/50 md:hidden"
            aria-label="Close menu"
            data-testid="managed-nav-backdrop"
            onClick={() => setDrawerOpen(false)}
          />
        ) : null}
        <div
          id={drawerId}
          ref={drawerRef}
          role={drawerOpen ? "dialog" : undefined}
          aria-modal={drawerOpen ? true : undefined}
          aria-label={drawerOpen ? "Navigation menu" : undefined}
          tabIndex={drawerOpen ? -1 : undefined}
          className={cn(
            "fixed inset-y-0 left-0 z-50 md:static md:z-auto md:flex",
            drawerOpen ? "flex" : "hidden"
          )}
          data-testid="managed-nav-drawer"
        >
          <ManagedSidebar onNavigate={() => setDrawerOpen(false)} />
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 md:hidden">
            <button
              type="button"
              className="inline-flex size-11 min-h-11 min-w-11 items-center justify-center rounded-lg border border-slate-200 text-slate-800"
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
            <span className="truncate text-sm font-medium text-slate-900">Ontologiql Cloud</span>
          </div>
          <OfflineBanner />
          <SupportImpersonationBanner />
          <main
            id="main-content"
            tabIndex={-1}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none"
          >
            {children}
          </main>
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
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-slate-900 focus:px-4 focus:text-sm focus:font-medium focus:text-white"
        data-testid="skip-to-main"
      >
        Skip to main content
      </a>
      <div
        className="flex h-dvh min-h-0 flex-col overflow-x-hidden bg-[var(--cloud-canvas)] text-foreground"
        data-testid="managed-bare-shell"
      >
        <OfflineBanner />
        <SupportImpersonationBanner />
        <main
          id="main-content"
          tabIndex={-1}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none"
        >
          {children}
        </main>
      </div>
    </ManagedSessionProvider>
  );
}

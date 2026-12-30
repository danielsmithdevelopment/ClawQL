"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { fetchManagedReview } from "@/lib/managed/client";
import { peekManagedHomePrefetch } from "@/lib/managed/home-prefetch";
import {
  isManagedNavActive,
  MANAGED_PRIMARY_NAV,
  MANAGED_SECONDARY_NAV,
  withReviewBadge,
  type ManagedNavItem,
} from "@/lib/managed/nav";
import { cn } from "@/lib/utils";

export const MANAGED_REVIEW_CHANGED = "clawql-managed-review-changed";
const THEME_STORAGE_KEY = "ontologiql-managed-theme";

type ThemePref = "system" | "light" | "dark";

export function notifyManagedReviewChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(MANAGED_REVIEW_CHANGED));
  }
}

function applyThemePreference(pref: ThemePref) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.remove("dark", "light");
  if (pref === "dark") root.classList.add("dark");
  else if (pref === "light") root.classList.add("light");
}

function NavLink({
  item,
  onNavigate,
}: {
  item: ManagedNavItem;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const active = isManagedNavActive(pathname, item.href);

  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      data-testid={`managed-nav-${item.href === "/" ? "home" : item.href.slice(1)}`}
      className={cn(
        "relative flex min-h-11 items-center justify-between rounded-lg px-3 py-2 text-sm transition-colors",
        active
          ? "bg-white/10 font-medium text-white"
          : "text-slate-300 hover:bg-white/5 hover:text-white"
      )}
    >
      <span className="flex items-center gap-2">
        {active ? <span className="size-1.5 rounded-full bg-copper-400" aria-hidden /> : null}
        {item.label}
      </span>
      {item.badge != null && item.badge > 0 ? (
        <span
          className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
          data-testid="review-nav-badge"
        >
          {item.badge}
        </span>
      ) : null}
    </Link>
  );
}

export function ManagedSidebar({ onNavigate }: { readonly onNavigate?: () => void } = {}) {
  const session = useManagedSession();
  const pathname = usePathname();
  const router = useRouter();
  const [reviewPending, setReviewPending] = useState(0);
  const [theme, setTheme] = useState<ThemePref>(() => {
    if (typeof window === "undefined") return "system";
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "light" || saved === "dark" || saved === "system") return saved;
    } catch {
      /* storage unavailable */
    }
    return "system";
  });

  useEffect(() => {
    applyThemePreference(theme);
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    const load = (usePrefetch: boolean) => {
      const prefetched = usePrefetch ? peekManagedHomePrefetch() : null;
      void (prefetched ? prefetched.then((bundle) => bundle.review) : fetchManagedReview())
        .then((res) => {
          if (cancelled) return;
          setReviewPending(Array.isArray(res.items) ? res.items.length : 0);
        })
        .catch(() => {
          if (cancelled) return;
          setReviewPending(0);
        });
    };
    load(true);
    const onChanged = () => load(false);
    window.addEventListener(MANAGED_REVIEW_CHANGED, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(MANAGED_REVIEW_CHANGED, onChanged);
    };
  }, [pathname]);

  const cycleTheme = () => {
    const next: ThemePref = theme === "system" ? "dark" : theme === "dark" ? "light" : "system";
    setTheme(next);
    applyThemePreference(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  };

  const primary = withReviewBadge(MANAGED_PRIMARY_NAV, reviewPending);

  return (
    <aside
      aria-label="Sidebar"
      className="flex h-full min-h-0 w-[min(15.5rem,calc(100vw-3rem))] shrink-0 flex-col bg-[var(--cloud-sidebar)] text-slate-100 md:w-[15.5rem]"
    >
      <div className="px-4 pt-5 pb-3">
        <Link
          href="/"
          onClick={onNavigate}
          className="flex min-h-11 items-center gap-2"
          aria-label="Ontologiql Cloud home"
        >
          <img
            src="/brand/clawql-wordmark-dark.png"
            srcSet="/brand/clawql-wordmark-dark.png 1x, /brand/clawql-wordmark-dark@2x.png 2x"
            alt=""
            width={426}
            height={105}
            className="h-7 w-auto"
          />
          <span className="text-sm font-normal text-slate-300">Cloud</span>
        </Link>
        <div
          className="mt-2 flex min-h-11 w-full items-center justify-between rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-left"
          data-testid="org-switcher"
        >
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{session.orgName}</span>
            <span className="block truncate text-xs text-slate-300">{session.planLabel}</span>
          </span>
        </div>
      </div>

      <nav
        aria-label="Primary navigation"
        className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-2 pb-3"
      >
        <div className="space-y-0.5">
          {primary.map((item) => (
            <NavLink key={item.href} item={item} onNavigate={onNavigate} />
          ))}
        </div>
        <div className="mt-auto space-y-0.5 border-t border-white/10 pt-3">
          {MANAGED_SECONDARY_NAV.map((item) => (
            <NavLink key={item.href} item={item} onNavigate={onNavigate} />
          ))}
        </div>
      </nav>

      <div className="shrink-0 border-t border-white/10 px-3 pt-2 pb-4">
        <Link
          href="/profile"
          onClick={onNavigate}
          className="flex min-h-11 items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-white/5"
          data-testid="managed-nav-profile"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-white/15 text-xs font-semibold text-white">
            {session.initials}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-white">
              {session.displayName}
            </span>
            <span className="block truncate text-xs text-slate-300">{session.role}</span>
          </span>
        </Link>
        <div className="mt-1 flex items-center gap-1">
          <button
            type="button"
            className="min-h-11 flex-1 rounded-md px-2 py-1.5 text-left text-xs text-slate-300 transition-colors hover:bg-white/5 hover:text-white"
            data-testid="sign-out"
            onClick={() => {
              void (async () => {
                await fetch("/api/auth/logout", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: "{}",
                }).catch(() => undefined);
                onNavigate?.();
                router.replace("/login");
                router.refresh();
              })();
            }}
          >
            Sign out
          </button>
          <button
            type="button"
            className="min-h-11 rounded-md px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:bg-white/5 hover:text-white"
            data-testid="theme-toggle"
            title="Switch light, dark, or system theme"
            onClick={cycleTheme}
          >
            Theme: {theme === "dark" ? "Dark" : theme === "light" ? "Light" : "Auto"}
          </button>
        </div>
        {session.mode === "mock" ? (
          <p className="mt-1 px-2 text-[11px] leading-snug text-slate-400">
            Local preview session
          </p>
        ) : null}
      </div>
    </aside>
  );
}

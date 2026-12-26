export type ManagedNavHref =
  | "/"
  | "/agent-chat"
  | "/sessions"
  | "/review"
  | "/gateway"
  | "/automations"
  | "/skills"
  | "/documents"
  | "/memory"
  | "/connections"
  | "/audit"
  | "/team"
  | "/usage"
  | "/settings"
  | "/profile"
  | "/devices";

export type ManagedNavItem = {
  readonly href: ManagedNavHref;
  readonly label: string;
  /** Omit or 0 hides the badge — never hard-code demo pending counts. */
  readonly badge?: number;
  readonly implemented: boolean;
};

/**
 * Launch sidebar — Gateway, Automations, and Skills stay off nav until
 * inventory backends exist (routes remain reachable by URL). Memory is in primary
 * nav (read-only org vault list/search). Agent Chat and Sessions read the org
 * session journal. Settings stays in secondary nav.
 * Launch lock: do not re-show Skills empty pages in nav or as primary
 * Home/Review CTAs — docs/release/console-live-empty-org-honesty.md.
 */
export const MANAGED_PRIMARY_NAV: readonly ManagedNavItem[] = [
  { href: "/", label: "Home", implemented: true },
  { href: "/agent-chat", label: "Agent Chat", implemented: true },
  { href: "/sessions", label: "Sessions", implemented: true },
  { href: "/review", label: "Review", implemented: true },
  { href: "/documents", label: "Documents", implemented: true },
  { href: "/memory", label: "Memory", implemented: true },
];

/** Surfaces hidden from launch nav; not empty stub pages in the sidebar. */
export const MANAGED_NAV_HIDDEN_UNTIL_READY: readonly ManagedNavHref[] = [
  "/gateway",
  "/automations",
  "/skills",
];

export const MANAGED_SECONDARY_NAV: readonly ManagedNavItem[] = [
  { href: "/connections", label: "Connections & keys", implemented: true },
  { href: "/audit", label: "Audit", implemented: true },
  { href: "/team", label: "Team", implemented: true },
  { href: "/usage", label: "Usage & billing", implemented: true },
  { href: "/devices", label: "Devices", implemented: true },
  { href: "/settings", label: "Settings", implemented: true },
];

/**
 * Usage Plan “Included” copy for launch honesty.
 * Only claim managed launch-nav surfaces (not {@link MANAGED_NAV_HIDDEN_UNTIL_READY}).
 * Short labels — do not invent Gateway / Skills / Automations.
 */
export const MANAGED_LAUNCH_INCLUDED_SURFACES =
  "Agent Chat, Sessions, Review, Documents, Memory, Devices, Audit, Connections, Team, Settings, Usage" as const;

export function withReviewBadge(
  items: readonly ManagedNavItem[],
  pendingCount: number,
): ManagedNavItem[] {
  return items.map((item) =>
    item.href === "/review"
      ? { ...item, badge: pendingCount > 0 ? pendingCount : undefined }
      : item,
  );
}

export function isManagedNavActive(pathname: string, href: ManagedNavHref): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

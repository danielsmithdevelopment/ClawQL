import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { cookies, headers } from "next/headers";
import { Geist } from "next/font/google";
import { redirect } from "next/navigation";

import { DeletedOrgPage } from "@/components/managed/DeletedOrgPage";
import { ManagedBareShell, ManagedShell } from "@/components/managed/ManagedShell";
import { NoOrganizationPage } from "@/components/managed/NoOrganizationPage";
import { RegisterPwa } from "@/components/managed/RegisterPwa";
import { managedPageSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { isAuthPublicPath } from "@/lib/managed/auth-paths";
import { isDeletedOrg } from "@/lib/managed/deleted-org";
import { MANAGED_PWA_MANIFEST_HREF } from "@/lib/managed/pwa";
import { resolveManagedLayoutSession } from "@/lib/managed/session";
import { cn } from "@/lib/utils";

import "@/styles/tailwind.css";

const geist = Geist({ subsets: ["latin"], variable: "--font-sans" });

const managed = isManagedConsole();

const brandIcons: Metadata["icons"] = {
  icon: [
    { url: "/favicon.ico", sizes: "any" },
    { url: "/brand/clawql-mark.png", type: "image/png", sizes: "512x512" },
  ],
  apple: [{ url: "/apple-touch-icon.png", type: "image/png", sizes: "180x180" }],
};

export const metadata: Metadata = managed
  ? {
      title: "Ontologiql Cloud",
      description:
        "Managed Ontologiql console — gateway, keys, billing, review, and audit for your organization.",
      icons: brandIcons,
      manifest: MANAGED_PWA_MANIFEST_HREF,
      appleWebApp: {
        capable: true,
        title: "Ontologiql Cloud",
        statusBarStyle: "default",
      },
    }
  : {
      title: "Ontologiql — Dashboard",
      description:
        "Agent chat, fleet status, and Vault-backed cluster configuration for Ontologiql.",
      icons: brandIcons,
    };

export const viewport: Viewport = {
  themeColor: managed
    ? [
        { media: "(prefers-color-scheme: light)", color: "#f3f3f1" },
        { media: "(prefers-color-scheme: dark)", color: "#1e2326" },
      ]
    : [
        { media: "(prefers-color-scheme: light)", color: "#f3f3f1" },
        { media: "(prefers-color-scheme: dark)", color: "#131719" },
      ],
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const managedSurface = isManagedConsole();
  const hdrs = await headers();
  // Prefer pathname (set by middleware after stripping client forgeries) over the
  // forgeable x-clawql-auth-public marker alone.
  const pathname = hdrs.get("x-clawql-pathname") ?? "";
  const authPublic = Boolean(pathname) && isAuthPublicPath(pathname);

  let body: ReactNode = children;
  if (managedSurface && !authPublic) {
    const cookieStore = await cookies();
    const accessToken =
      cookieStore.get("sb-access-token")?.value ??
      cookieStore.get("clawql-supabase-access-token")?.value ??
      null;
    // Fake Supabase stub + cookie (anti-demo) or real Auth — never an env bypass.
    // No token + mock disallowed → render children without resolving (404s must not 500).
    // Must await: token paths hit async Supabase user lookup (runSync → AsyncFiberError).
    const layoutSession = await resolveManagedLayoutSession({ accessToken });
    if (layoutSession.kind === "signed-out") {
      const next =
        pathname && pathname !== "/" ? `?${new URLSearchParams({ next: pathname })}` : "";
      redirect(`/login${next}`);
    }
    if (
      layoutSession.kind === "session" &&
      layoutSession.session.orgId &&
      (await isDeletedOrg(layoutSession.session.orgId))
    ) {
      body = <DeletedOrgPage orgName={layoutSession.session.orgName} />;
    } else if (layoutSession.kind === "session") {
      const session = await managedPageSession(layoutSession.session);
      const pairPage = pathname === "/local-inference/pair";
      // An invite is how someone without an organization gets into one.
      const needsOrg = session.mode === "supabase" && !session.orgId && pathname !== "/invite";
      body = needsOrg ? (
        <NoOrganizationPage email={session.email} />
      ) : pairPage ? (
        <ManagedBareShell session={session}>{children}</ManagedBareShell>
      ) : (
        <ManagedShell session={session}>{children}</ManagedShell>
      );
    }
  }

  return (
    <html
      lang="en"
      className={cn(managedSurface ? "managed" : "dark", "h-full", "font-sans", geist.variable)}
    >
      <head>
        <link rel="preload" as="image" href="/brand/clawql-wordmark-dark.png" />
        <link rel="preload" as="image" href="/brand/clawql-wordmark-dark@2x.png" />
        {managedSurface ? (
          <>
            <link rel="preload" as="image" href="/brand/clawql-wordmark-light.png" />
            <link rel="preload" as="image" href="/brand/clawql-wordmark-light@2x.png" />
          </>
        ) : null}
      </head>
      <body
        className={cn(
          "min-h-dvh antialiased",
          managedSurface
            ? "overflow-hidden bg-[var(--cloud-canvas)] text-slate-900"
            : "overflow-hidden bg-claw-bg text-zinc-100"
        )}
      >
        {managedSurface ? <RegisterPwa /> : null}
        {body}
      </body>
    </html>
  );
}

/**
 * P10 regression guard (seed ac6ad7178): every managed API route must either
 * pass the session org into stores / resolveTrustedOrgIdEffect, or be listed
 * as deploy-scoped and call refuseSharedMultiTenantDeployScoped.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { DEPLOY_SCOPED_MANAGED_ROUTES } from "./deploy-scoped";

const managedApiRoot = join(fileURLToPath(new URL("../../app/api/managed", import.meta.url)));

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) {
      out.push(...listRouteFiles(abs));
    } else if (name === "route.ts") {
      out.push(abs);
    }
  }
  return out;
}

function routeKey(abs: string): string {
  const rel = relative(managedApiRoot, abs).replace(/\\/g, "/");
  return rel.replace(/\/route\.ts$/, "");
}

describe("P10 managed route org guard (ac6ad7178)", () => {
  it("every managed route passes session org or is deploy-scoped", () => {
    const files = listRouteFiles(managedApiRoot);
    expect(files.length).toBeGreaterThan(5);

    const deploySet = new Set<string>(DEPLOY_SCOPED_MANAGED_ROUTES);
    const foundDeploy = new Set<string>();

    for (const abs of files) {
      const key = routeKey(abs);
      const src = readFileSync(abs, "utf8");
      const isDeploy = deploySet.has(key);

      if (isDeploy) {
        foundDeploy.add(key);
        expect(
          src.includes("refuseSharedMultiTenantDeployScoped"),
          `${key}: deploy-scoped route must call refuseSharedMultiTenantDeployScoped`
        ).toBe(true);
        continue;
      }

      const passesSessionOrg =
        /auth\.session\.orgId|session\.orgId/.test(src) ||
        src.includes("resolveTrustedOrgIdEffect") ||
        // Support impersonation forwards the whole ManagedSession (includes orgId).
        /actor:\s*session\b/.test(src) ||
        // Team invite accept: org comes from the invite token; session is forwarded whole.
        /session:\s*auth\.session\b/.test(src) ||
        // Agent Chat env API: org comes from the validated per-turn token, not a cookie.
        (src.includes("validateAgentChatTurnTokenEffect") &&
          src.includes("claims.orgId") &&
          src.includes("Turn token is missing org or session binding")) ||
        // Guest link: org comes from the link URL and the token is checked against that org.
        (src.includes("readAgentChatGuestViewEffect") && src.includes("guestTokenFromRequest"));

      expect(
        passesSessionOrg,
        `${key}: must pass auth.session.orgId (or resolveTrustedOrgIdEffect / actor: session / a bound turn or guest token), or join DEPLOY_SCOPED_MANAGED_ROUTES`
      ).toBe(true);
    }

    for (const key of deploySet) {
      expect(
        foundDeploy.has(key),
        `DEPLOY_SCOPED_MANAGED_ROUTES entry "${key}" has no route.ts`
      ).toBe(true);
    }
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  MANAGED_PWA_MANIFEST_HREF,
  MANAGED_PWA_NETWORK_ONLY_PATHS,
  MANAGED_PWA_SCOPE,
  MANAGED_PWA_START_URL,
} from "./pwa";

const dashboardRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function readPublic(name: string): string {
  return readFileSync(path.join(dashboardRoot, "public", name), "utf8");
}

describe("managed dashboard PWA", () => {
  it("scopes the installable console to origin root, not /app", () => {
    const manifest = JSON.parse(readPublic("manifest.webmanifest")) as {
      name?: string;
      display?: string;
      scope?: string;
      start_url?: string;
      icons?: Array<{ src?: string; sizes?: string }>;
    };
    expect(manifest.name).toBe("Ontologiql Cloud");
    expect(manifest.display).toBe("standalone");
    expect(manifest.scope).toBe("/");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).not.toBe("/app");
    expect(MANAGED_PWA_SCOPE).toBe("/");
    expect(MANAGED_PWA_START_URL).toBe("/");
    expect(MANAGED_PWA_MANIFEST_HREF).toBe("/manifest.webmanifest");
    expect(manifest.icons?.some((icon) => icon.sizes === "192x192")).toBe(true);
    expect(manifest.icons?.some((icon) => icon.sizes === "512x512")).toBe(true);
  });

  it("service worker source does not cache /api/managed/agent-chat", () => {
    const src = readPublic("sw.js");
    expect(src).toContain("/api/managed/agent-chat");
    expect(MANAGED_PWA_NETWORK_ONLY_PATHS).toContain("/api/managed/agent-chat");
    expect(src).toMatch(/event\.respondWith\(\s*fetch\(\s*event\.request\s*\)\s*\)/);
    expect(src).toMatch(/url\.origin !== self\.location\.origin/);
    expect(src).not.toMatch(/caches\.open\s*\(/);
    expect(src).not.toMatch(/caches\.match\s*\(/);
    expect(src).not.toMatch(/cache\.(put|add|addAll)\s*\(/);
    expect(src).not.toMatch(/CacheStorage/);
  });
});

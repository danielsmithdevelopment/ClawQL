/**
 * D6b Part C — desktop per-launch cookie + Host allowlist (DT1–DT6).
 * @see docs/security/dynamic-pass-d6-wire-surfaces.md
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DASHBOARD_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DESKTOP_PATHS = join(DASHBOARD_ROOT, "../desktop/src/paths.mjs");

describe("D6b desktop API auth wire (DT1–DT6)", () => {
  const prev: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_DESKTOP_API_TOKEN",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NODE_ENV",
  ] as const;

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_DESKTOP_MODE = "1";
    process.env.CLAWQL_DESKTOP_API_TOKEN = "launch-token-alpha";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    process.env.NODE_ENV = "production";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  function req(init: { host?: string; token?: string | null; cookie?: string } = {}): Request {
    const headers = new Headers();
    headers.set("host", init.host ?? "127.0.0.1:3040");
    if (init.token) headers.set("x-clawql-desktop-token", init.token);
    if (init.cookie) headers.set("cookie", init.cookie);
    return new Request("http://127.0.0.1:3040/api/local/providers", { headers });
  }

  it("DT1) no cookie / header / bearer → 401", async () => {
    const { requireDesktopApiAuth } = await import("./api-auth");
    const denied = requireDesktopApiAuth(req({ token: null }));
    expect(denied?.status).toBe(401);
    const body = (await denied!.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Authentication required|Unauthorized/i);
  });

  it("DT2) wrong token → 401", async () => {
    const { requireDesktopApiAuth } = await import("./api-auth");
    const denied = requireDesktopApiAuth(req({ token: "wrong-token" }));
    expect(denied?.status).toBe(401);
  });

  it("DT3) correct token, Host: evil.example → 403 Forbidden host", async () => {
    const { requireDesktopApiAuth } = await import("./api-auth");
    const denied = requireDesktopApiAuth(
      req({ token: "launch-token-alpha", host: "evil.example" })
    );
    expect(denied?.status).toBe(403);
    const body = (await denied!.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Forbidden host/i);
  });

  it("DT4) correct token, Host: 127.0.0.1 → null (allowed)", async () => {
    const { requireDesktopApiAuth } = await import("./api-auth");
    expect(requireDesktopApiAuth(req({ token: "launch-token-alpha", host: "127.0.0.1:3040" }))).toBeNull();
    expect(
      requireDesktopApiAuth(
        req({
          host: "127.0.0.1:3040",
          cookie: "clawql-desktop-api-token=launch-token-alpha",
        })
      )
    ).toBeNull();
  });

  it("DT5) two desktopServiceEnv() calls without preset token → distinct tokens", async () => {
    delete process.env.CLAWQL_DESKTOP_API_TOKEN;
    const { desktopServiceEnv } = await import(pathToFileURL(DESKTOP_PATHS).href);
    const a = desktopServiceEnv("/tmp/clawql-d6b-dt5-a");
    // Clear so the next call mints again (per-launch).
    delete process.env.CLAWQL_DESKTOP_API_TOKEN;
    const b = desktopServiceEnv("/tmp/clawql-d6b-dt5-b");
    expect(a.CLAWQL_DESKTOP_API_TOKEN).toBeTruthy();
    expect(b.CLAWQL_DESKTOP_API_TOKEN).toBeTruthy();
    expect(a.CLAWQL_DESKTOP_API_TOKEN).not.toBe(b.CLAWQL_DESKTOP_API_TOKEN);
  });

  it("DT6) previous-launch token after env rotate → 401", async () => {
    const { requireDesktopApiAuth } = await import("./api-auth");
    const old = "launch-token-alpha";
    process.env.CLAWQL_DESKTOP_API_TOKEN = "launch-token-beta";
    const denied = requireDesktopApiAuth(req({ token: old }));
    expect(denied?.status).toBe(401);
    expect(requireDesktopApiAuth(req({ token: "launch-token-beta" }))).toBeNull();
  });
});

/**
 * D6b Part C + Y1 — desktop Host/token gates through middleware + local providers route.
 * @see docs/security/dynamic-pass-d6-wire-surfaces.md
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { NextRequest } from "next/server";

const DASHBOARD_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DESKTOP_PATHS = join(DASHBOARD_ROOT, "../desktop/src/paths.mjs");

function isMiddlewarePassThrough(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

describe("D6b desktop API auth wire (DT1–DT6) — Y1 middleware + providers", () => {
  let home: string;
  const prev: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_DESKTOP_API_TOKEN",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "NODE_ENV",
  ] as const;

  beforeEach(async () => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    home = await mkdtemp(join(tmpdir(), "clawql-d6b-dt-"));
    process.env.CLAWQL_DESKTOP_MODE = "1";
    process.env.CLAWQL_DESKTOP_API_TOKEN = "launch-token-alpha";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = home;
    process.env.NODE_ENV = "production";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  function rawReq(init: {
    host?: string;
    token?: string | null;
    cookie?: string;
  } = {}): Request {
    const headers = new Headers();
    headers.set("host", init.host ?? "127.0.0.1:3040");
    if (init.token) headers.set("x-clawql-desktop-token", init.token);
    if (init.cookie) headers.set("cookie", init.cookie);
    return new Request("http://127.0.0.1:3040/api/local/providers", { headers });
  }

  /** Y1: middleware first, then the real providers GET handler. */
  async function callProviders(init: {
    host?: string;
    token?: string | null;
    cookie?: string;
  } = {}): Promise<Response> {
    const { middleware } = await import("@/middleware");
    const { GET } = await import("@/app/api/local/providers/route");
    const req = rawReq(init);
    const nextReq = new NextRequest(req.url, { headers: req.headers, method: "GET" });
    const mw = await middleware(nextReq);
    if (!isMiddlewarePassThrough(mw)) return mw;
    return GET(req);
  }

  it("DT1) no cookie / header / bearer → 401 (middleware)", async () => {
    const res = await callProviders({ token: null });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Authentication required/i);
  });

  it("DT2) wrong token → 401 (handler after middleware pass)", async () => {
    const res = await callProviders({ token: "wrong-token" });
    expect(res.status).toBe(401);
  });

  it("DT3) correct token, Host: evil.example → 403 Forbidden host (middleware)", async () => {
    const res = await callProviders({
      token: "launch-token-alpha",
      host: "evil.example",
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Forbidden host/i);
  });

  it("DT4) correct token, Host: 127.0.0.1 → 200 providers JSON", async () => {
    const res = await callProviders({
      token: "launch-token-alpha",
      host: "127.0.0.1:3040",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { masked?: boolean; values?: unknown };
    expect(body.masked).toBe(true);
    expect(body.values).toBeTruthy();

    const cookieRes = await callProviders({
      host: "127.0.0.1:3040",
      cookie: "clawql-desktop-api-token=launch-token-alpha",
    });
    expect(cookieRes.status).toBe(200);
  });

  it("DT5) two desktopServiceEnv() calls without preset token → distinct tokens", async () => {
    delete process.env.CLAWQL_DESKTOP_API_TOKEN;
    const { desktopServiceEnv } = await import(pathToFileURL(DESKTOP_PATHS).href);
    const a = desktopServiceEnv("/tmp/clawql-d6b-dt5-a");
    delete process.env.CLAWQL_DESKTOP_API_TOKEN;
    const b = desktopServiceEnv("/tmp/clawql-d6b-dt5-b");
    expect(a.CLAWQL_DESKTOP_API_TOKEN).toBeTruthy();
    expect(b.CLAWQL_DESKTOP_API_TOKEN).toBeTruthy();
    expect(a.CLAWQL_DESKTOP_API_TOKEN).not.toBe(b.CLAWQL_DESKTOP_API_TOKEN);
  });

  it("DT6) previous-launch token after env rotate → 401 (handler)", async () => {
    process.env.CLAWQL_DESKTOP_API_TOKEN = "launch-token-beta";
    const denied = await callProviders({ token: "launch-token-alpha" });
    expect(denied.status).toBe(401);
    const ok = await callProviders({ token: "launch-token-beta" });
    expect(ok.status).toBe(200);
  });
});

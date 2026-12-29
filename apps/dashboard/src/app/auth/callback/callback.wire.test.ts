/** GET /auth/callback?token_hash= — an emailed link must not replace the person who is signed in. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { mintAccessTokenJwt } from "@/test-utils/d6b-wire-harness";

const jar = vi.hoisted(() => ({ get: () => undefined }));
vi.mock("next/headers", () => ({ cookies: async () => jar }));

const token = (sub: string) =>
  mintAccessTokenJwt({ sub, exp: Math.floor(Date.now() / 1000) + 600 });

beforeEach(() => {
  vi.stubEnv("CLAWQL_CONSOLE_SURFACE", "managed");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://auth.example.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/auth/v1/verify")) {
      return Response.json({ access_token: token("link-owner"), user: { id: "link-owner" } });
    }
    if (String(url).endsWith("/auth/v1/user")) {
      const sent = new Headers(init?.headers).get("authorization") ?? "";
      const payload = sent.split(".")[1];
      if (!payload) return Response.json({ msg: "ended" }, { status: 401 });
      const { sub } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { sub: string };
      return Response.json({ id: sub, email: `${sub}@example.test` });
    }
    return Response.json({}, { status: 404 });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function openLink(current?: string) {
  const { GET } = await import("./route");
  const res = await GET(
    new Request("https://console.example.test/auth/callback?token_hash=h&type=magiclink", {
      headers: current ? { cookie: `clawql-supabase-access-token=${current}` } : {},
    })
  );
  const url = new URL(res.headers.get("location")!);
  const signedIn = res.headers.getSetCookie().some((c) => /access-token=[^;]/.test(c));
  return { path: url.pathname, error: url.searchParams.get("error"), signedIn };
}

it("refuses a link that belongs to someone else", async () => {
  expect(await openLink(token("me"))).toEqual({
    path: "/login",
    error: expect.stringContaining("already signed in as another person"),
    signedIn: false,
  });
});

it("signs in its owner, whether signed out, already signed in, or with an ended sign-in", async () => {
  for (const current of [undefined, token("link-owner"), "ended"]) {
    expect(await openLink(current)).toEqual({ path: "/agent-chat", error: null, signedIn: true });
  }
});

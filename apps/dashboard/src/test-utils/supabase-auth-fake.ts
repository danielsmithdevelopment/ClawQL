/**
 * Stateful Supabase Auth fake: passwords, one-time email links, sessions, refresh
 * tokens and admin metadata behave as the real service documents them, so a test can
 * prove that something stopped working instead of only that a call was made.
 *
 * Kept deliberately strict where the product could be wrong and not notice:
 * - `redirect_to` is read from the query string or the `redirect_to` header, never the body.
 * - admin calls need the service role key and an existing user id (404 otherwise).
 * - there is no "log out this user" admin endpoint.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type FakeAuthUser = {
  readonly id: string;
  email: string;
  password: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
};

export type FakeAuthEmail = {
  readonly to: string;
  readonly type: "magiclink" | "recovery";
  readonly tokenHash: string;
  readonly redirectTo: string;
  /** What the email links to when the template uses `{{ .RedirectTo }}` and `{{ .TokenHash }}`. */
  readonly link: string;
};

type FakeSession = {
  readonly id: string;
  readonly userId: string;
  readonly signedInAtSec: number;
  refreshToken: string;
  /** Still accepted for a few seconds, for requests that were already on their way. */
  previousRefresh?: { readonly token: string; readonly untilMs: number };
  alive: boolean;
};

type IssuedAccess = { readonly sessionId: string; readonly expSec: number };

export type SupabaseAuthFake = {
  readonly baseUrl: string;
  readonly anonKey: string;
  readonly serviceKey: string;
  readonly emails: readonly FakeAuthEmail[];
  readonly requests: readonly string[];
  /** Lifetime of new access tokens, in seconds. */
  accessTtlSec: number;
  /** How admin user updates answer: normally, with an error status, or never. */
  adminUpdates: "ok" | "hang" | 404 | 500;
  addUser: (input: {
    email: string;
    password?: string;
    id?: string;
    app_metadata?: Record<string, unknown>;
    user_metadata?: Record<string, unknown>;
  }) => FakeAuthUser;
  user: (id: string) => FakeAuthUser | undefined;
  users: () => readonly FakeAuthUser[];
  /** Sign in without the console, for tests that start already signed in. */
  signIn: (
    userId: string,
    opts?: { signedInSecondsAgo?: number }
  ) => {
    accessToken: string;
    refreshToken: string;
  };
  liveSessions: (userId: string) => number;
  close: () => Promise<void>;
};

const REFRESH_REUSE_MS = 10_000;

const nowSec = () => Math.floor(Date.now() / 1000);

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("error", reject);
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

export async function startSupabaseAuthFake(
  opts: { readonly port?: number; readonly siteUrl?: string } = {}
): Promise<SupabaseAuthFake> {
  const users = new Map<string, FakeAuthUser>();
  const sessions = new Map<string, FakeSession>();
  const access = new Map<string, IssuedAccess>();
  const links = new Map<string, { userId: string; type: string }>();
  const emails: FakeAuthEmail[] = [];
  const requests: string[] = [];
  const anonKey = `anon-${randomBytes(8).toString("hex")}`;
  const serviceKey = `service-${randomBytes(8).toString("hex")}`;
  const siteUrl = opts.siteUrl ?? "http://site-url.invalid";

  const publicUser = (u: FakeAuthUser) => ({
    id: u.id,
    email: u.email,
    email_confirmed_at: "2026-01-01T00:00:00.000Z",
    app_metadata: u.app_metadata,
    user_metadata: u.user_metadata,
  });
  const byEmail = (email: unknown) =>
    [...users.values()].find(
      (u) =>
        u.email ===
        String(email ?? "")
          .trim()
          .toLowerCase()
    );

  function issue(session: FakeSession) {
    const exp = nowSec() + fake.accessTtlSec;
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const accessToken = `${part({ alg: "HS256", typ: "JWT" })}.${part({
      sub: session.userId,
      session_id: session.id,
      aud: "authenticated",
      iat: nowSec(),
      exp,
      amr: [{ method: "password", timestamp: session.signedInAtSec }],
      jti: randomUUID(),
    })}.${randomBytes(16).toString("base64url")}`;
    access.set(accessToken, { sessionId: session.id, expSec: exp });
    return accessToken;
  }

  function openSession(userId: string, signedInSecondsAgo = 0) {
    const session: FakeSession = {
      id: randomUUID(),
      userId,
      signedInAtSec: nowSec() - signedInSecondsAgo,
      refreshToken: randomBytes(12).toString("base64url"),
      alive: true,
    };
    sessions.set(session.id, session);
    return { session, accessToken: issue(session) };
  }

  const tokenBody = (session: FakeSession, accessToken: string) => ({
    access_token: accessToken,
    refresh_token: session.refreshToken,
    token_type: "bearer",
    expires_in: fake.accessTtlSec,
    user: publicUser(users.get(session.userId)!),
  });

  function sessionForBearer(req: IncomingMessage): FakeSession | null {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    const issued = access.get(token);
    if (!issued || issued.expSec <= nowSec()) return null;
    const session = sessions.get(issued.sessionId);
    return session?.alive && users.has(session.userId) ? session : null;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/^\/auth\/v1/, "");
    const method = req.method ?? "GET";
    requests.push(`${method} ${path}${url.search}`);
    const body = await readBody(req);
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 204 ? undefined : JSON.stringify(value));
    };
    const refuse = (status: number, code: string, msg: string) =>
      send(status, { code: status, error_code: code, msg });

    if (path === "/token" && method === "POST") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "password") {
        const user = byEmail(body.email);
        if (!user || !user.password || user.password !== body.password) {
          return refuse(400, "invalid_credentials", "Invalid login credentials");
        }
        const { session, accessToken } = openSession(user.id);
        return send(200, tokenBody(session, accessToken));
      }
      if (grant === "refresh_token") {
        const session = [...sessions.values()].find(
          (s) =>
            s.alive &&
            (s.refreshToken === body.refresh_token ||
              (s.previousRefresh?.token === body.refresh_token &&
                s.previousRefresh.untilMs > Date.now()))
        );
        if (!session) {
          return refuse(400, "refresh_token_not_found", "Invalid Refresh Token: Not Found");
        }
        if (session.refreshToken === body.refresh_token) {
          session.previousRefresh = {
            token: session.refreshToken,
            untilMs: Date.now() + REFRESH_REUSE_MS,
          };
          session.refreshToken = randomBytes(12).toString("base64url");
        }
        return send(200, tokenBody(session, issue(session)));
      }
      return refuse(400, "unsupported_grant_type", "Unsupported grant");
    }

    if ((path === "/otp" || path === "/recover") && method === "POST") {
      const user = byEmail(body.email);
      if (user) {
        const type = path === "/otp" ? ("magiclink" as const) : ("recovery" as const);
        const tokenHash = randomBytes(16).toString("hex");
        const redirectTo =
          String(req.headers["redirect_to"] ?? "") ||
          url.searchParams.get("redirect_to") ||
          siteUrl;
        links.set(tokenHash, { userId: user.id, type });
        const link = `${redirectTo}${redirectTo.includes("?") ? "&" : "?"}token_hash=${tokenHash}&type=${type}`;
        emails.push({ to: user.email, type, tokenHash, redirectTo, link });
      }
      return send(200, {});
    }

    if (path === "/verify" && method === "POST") {
      const link = links.get(String(body.token_hash ?? ""));
      if (!link || link.type !== body.type) {
        return refuse(403, "otp_expired", "Email link is invalid or has expired");
      }
      links.delete(String(body.token_hash));
      const { session, accessToken } = openSession(link.userId);
      return send(200, tokenBody(session, accessToken));
    }

    if (path === "/user") {
      const session = sessionForBearer(req);
      if (!session) {
        return refuse(403, "session_not_found", "Session from session_id claim does not exist");
      }
      const user = users.get(session.userId)!;
      if (method === "PUT") {
        if (typeof body.password === "string") user.password = body.password;
        if (body.data && typeof body.data === "object")
          Object.assign(user.user_metadata, body.data);
      }
      return send(200, publicUser(user));
    }

    if (path === "/logout" && method === "POST") {
      const current = sessionForBearer(req);
      if (!current) return refuse(403, "session_not_found", "Session does not exist");
      const scope = url.searchParams.get("scope") ?? "global";
      for (const s of sessions.values()) {
        if (s.userId !== current.userId) continue;
        if (scope === "local" && s.id !== current.id) continue;
        if (scope === "others" && s.id === current.id) continue;
        s.alive = false;
      }
      return send(204, null);
    }

    const admin = /^\/admin\/users\/([^/]+)$/.exec(path);
    if (admin) {
      if (req.headers.authorization !== `Bearer ${serviceKey}`) {
        return refuse(403, "not_admin", "User not allowed");
      }
      const user = users.get(decodeURIComponent(admin[1]!));
      if (!user) return refuse(404, "user_not_found", "User not found");
      if (method === "PUT" && fake.adminUpdates === "hang") return;
      if (method === "PUT" && fake.adminUpdates !== "ok") {
        return refuse(fake.adminUpdates, "unexpected_failure", "Identity service failure");
      }
      if (method === "PUT") {
        for (const [k, v] of Object.entries((body.app_metadata as object | undefined) ?? {})) {
          if (v === null) delete user.app_metadata[k];
          else user.app_metadata[k] = v;
        }
      }
      if (method === "DELETE") users.delete(user.id);
      return send(200, publicUser(user));
    }
    return refuse(404, "not_found", "Not found");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 500, msg: "fake sign-in service failed" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listen address");

  const fake: SupabaseAuthFake = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    anonKey,
    serviceKey,
    emails,
    requests,
    accessTtlSec: 3600,
    adminUpdates: "ok",
    addUser(input) {
      const user: FakeAuthUser = {
        id: input.id ?? randomUUID(),
        email: input.email.trim().toLowerCase(),
        password: input.password ?? "",
        app_metadata: { ...input.app_metadata },
        user_metadata: { ...input.user_metadata },
      };
      users.set(user.id, user);
      return user;
    },
    user: (id) => users.get(id),
    users: () => [...users.values()],
    signIn(userId, signInOpts) {
      if (!users.has(userId)) throw new Error(`unknown user ${userId}`);
      const { session, accessToken } = openSession(userId, signInOpts?.signedInSecondsAgo);
      return { accessToken, refreshToken: session.refreshToken };
    },
    liveSessions: (userId) =>
      [...sessions.values()].filter((s) => s.alive && s.userId === userId).length,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
  return fake;
}

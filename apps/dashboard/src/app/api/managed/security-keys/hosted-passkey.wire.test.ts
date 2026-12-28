/**
 * Hosted passkey path: enrollment on the configured console host stores a
 * credential that later works, and a forged Host is refused.
 */
import path from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  listSupportAuditRuntimeEffect,
  resetImpersonationForTestsEffect,
} from "@/lib/managed/live/impersonation";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  parkHighRiskChange,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { corruptAssertionSignature, createSoftAuthenticator } from "@/test-utils/soft-webauthn";

const ORG = "org_hosted_passkey";

describe("hosted passkey request path", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_PASSKEY_RP_ID",
    "CLAWQL_SUPPORT_RECOVERY_TOKEN",
    "CLAWQL_EMAIL_PROVIDER",
    "CLAWQL_EMAIL_DRY_RUN",
    "CLAWQL_EMAIL_RESEND_API_KEY",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-hosted-passkey-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040",
        CLAWQL_PASSKEY_RP_ID: "localhost",
      },
    });
    await provisionInternalWireOrg("org_hosted_passkey");
    await Effect.runPromise(resetImpersonationForTestsEffect());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function approverToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: "user-hosted-passkey",
      iat: now,
      auth_time: now,
      aud: "authenticated",
    });
    stub.users.set(token, {
      id: "user-hosted-passkey",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: "org_hosted_passkey", org_name: "Hosted" },
      user_metadata: { full_name: "Approver" },
    });
    await ensureInternalWireMember({
      orgId: "org_hosted_passkey",
      userId: "user-hosted-passkey",
      email: "approver@example.com",
    });
    return token;
  }

  it("enrolls a passkey on the configured console host and the stored credential works", async () => {
    const token = await approverToken();
    const { GET, POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({ action: "enroll_challenge" }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challenged = (await challengeRes.json()) as {
      challenge?: string;
      options?: { rp?: { id?: string } };
    };
    expect(challenged.challenge).toBeTruthy();
    expect(challenged.options?.rp?.id).toBe("localhost");

    const soft = createSoftAuthenticator();
    const registration = soft.createRegistration({
      challenge: challenged.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
    });
    const verifyRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "enroll_verify",
          response: registration,
          label: "hosted-key",
        }),
      })
    );
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as { ok?: boolean; key?: { id?: string } };
    expect(verified.ok).toBe(true);
    expect(verified.key?.id).toBe(soft.credentialId);

    const listed = await GET(
      managedRequest(token, {
        method: "GET",
        host: "localhost:3040",
      })
    );
    expect(listed.status).toBe(200);
    const keys = (await listed.json()) as { keys?: { id?: string; label?: string }[] };
    expect(
      keys.keys?.some((key) => key.id === soft.credentialId && key.label === "hosted-key")
    ).toBe(true);

    const gate = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({ action: "enroll_gate_challenge" }),
      })
    );
    expect(gate.status).toBe(200);
    const gateBody = (await gate.json()) as {
      challenge?: string;
      options?: { rpId?: string; allowCredentials?: { id?: string }[] };
    };
    expect(gateBody.challenge).toBeTruthy();
    expect(gateBody.options?.allowCredentials?.some((cred) => cred.id === soft.credentialId)).toBe(
      true
    );

    const assertion = soft.signAssertion({
      challenge: gateBody.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
      counter: 1,
    });
    const secondChallenge = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "enroll_challenge",
          gateResponse: assertion,
        }),
      })
    );
    expect(secondChallenge.status).toBe(200);
    const secondBody = (await secondChallenge.json()) as { challenge?: string; firstKey?: boolean };
    expect(secondBody.challenge).toBeTruthy();
    expect(secondBody.firstKey).toBe(false);
  });

  it("refuses a passkey challenge with a forged Host header", async () => {
    const token = await approverToken();
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        host: "evil.example",
        body: JSON.stringify({ action: "enroll_challenge" }),
      })
    );
    expect(res.status).toBe(403);
  });

  type Key = ReturnType<typeof createSoftAuthenticator>;
  type Reply = { status: number; body: Record<string, unknown> };
  const SITE = { rpId: "localhost", origin: "http://localhost:3040" };

  async function person(
    name: string,
    opts: { orgRole?: "billing_admin" | "member"; signedInSecondsAgo?: number } = {}
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: name,
      iat: now,
      auth_time: now - (opts.signedInSecondsAgo ?? 0),
      jti: Math.random(),
    });
    stub.users.set(token, {
      id: name,
      email: `${name}@example.com`,
      app_metadata: { role: "Approver", org_id: ORG, org_name: "Hosted" },
      user_metadata: { full_name: name },
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: name,
      email: `${name}@example.com`,
      orgRole: opts.orgRole,
    });
    return token;
  }

  async function answer(res: Response): Promise<Reply> {
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function keys(token: string, body?: Record<string, unknown>): Promise<Reply> {
    resetManagedRateLimitBucketsForTests();
    const { GET, POST } = await import("./route");
    const req = managedRequest(token, {
      method: body ? "POST" : "GET",
      host: "localhost:3040",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return answer(body ? await POST(req) : await GET(req));
  }

  const listed = async (token: string) =>
    ((await keys(token)).body.keys as { id: string }[]).map((k) => k.id).sort();

  let useCount = 0;
  const assertWith = (key: Key, challenge: unknown) =>
    key.signAssertion({ challenge: String(challenge), ...SITE, counter: ++useCount });

  /** Start adding a key, proving an existing one when there is one. */
  async function startEnroll(token: string, proveWith?: Key): Promise<Reply> {
    if (!proveWith) return keys(token, { action: "enroll_challenge" });
    const gate = await keys(token, { action: "enroll_gate_challenge" });
    expect(gate.status).toBe(200);
    return keys(token, {
      action: "enroll_challenge",
      gateResponse: assertWith(proveWith, gate.body.challenge),
    });
  }

  async function enroll(token: string, proveWith?: Key): Promise<Key> {
    const started = await startEnroll(token, proveWith);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const key = createSoftAuthenticator();
    const done = await keys(token, {
      action: "enroll_verify",
      response: key.createRegistration({ challenge: String(started.body.challenge), ...SITE }),
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return key;
  }

  const startRevoke = (token: string, key: Key) =>
    keys(token, { action: "revoke_challenge", credentialId: key.credentialId });
  const finishRevoke = (token: string, key: Key, response?: unknown) =>
    keys(token, { action: "revoke_verify", credentialId: key.credentialId, response });

  const auditOf = async (action: string) =>
    (await Effect.runPromise(listSupportAuditRuntimeEffect(ORG))).filter(
      (e) => e.action === action
    );

  it("PK-01: a first passkey is listed and leaves one audit entry", async () => {
    const token = await person("pk-one");
    const key = await enroll(token);
    expect(await listed(token)).toEqual([key.credentialId]);
    expect(await auditOf("passkey.enroll")).toMatchObject([
      { actor: "pk-one@example.com", outcome: "First passkey enrolled (Passkey)", tone: "ok" },
    ]);
  });

  it("PK-02: a second passkey needs the first one, and then both are listed", async () => {
    const token = await person("pk-two");
    const first = await enroll(token);
    expect((await startEnroll(token)).status).toBe(403);
    const stranger = createSoftAuthenticator();
    expect((await startEnroll(token, stranger)).status).toBe(403);
    expect(await listed(token)).toEqual([first.credentialId]);

    const second = await enroll(token, first);
    expect(await listed(token)).toEqual([first.credentialId, second.credentialId].sort());
  });

  it("PK-03: an invalid or replayed registration is refused and nothing is stored", async () => {
    const token = await person("pk-three");
    const register = async (change: (r: ReturnType<Key["createRegistration"]>) => unknown) => {
      const started = await startEnroll(token);
      const registration = createSoftAuthenticator().createRegistration({
        challenge: String(started.body.challenge),
        ...SITE,
      });
      return keys(token, { action: "enroll_verify", response: change(registration) });
    };
    const withClientData = (r: ReturnType<Key["createRegistration"]>, patch: object) => {
      const data = JSON.parse(Buffer.from(r.response.clientDataJSON, "base64url").toString());
      const clientDataJSON = Buffer.from(JSON.stringify({ ...data, ...patch })).toString(
        "base64url"
      );
      return { ...r, response: { ...r.response, clientDataJSON } };
    };
    const bad: Record<string, (r: ReturnType<Key["createRegistration"]>) => unknown> = {
      "another site": (r) => withClientData(r, { origin: "https://evil.example" }),
      "a challenge we never sent": (r) => withClientData(r, { challenge: "bmV2ZXItc2VudA" }),
      "an assertion instead of a registration": (r) => withClientData(r, { type: "webauthn.get" }),
      "a damaged attestation": (r) => ({
        ...r,
        response: { ...r.response, attestationObject: "AAAA" },
      }),
    };
    for (const [name, change] of Object.entries(bad)) {
      expect((await register(change)).status, name).toBe(403);
      expect(await listed(token), name).toEqual([]);
    }

    let used: unknown;
    expect((await register((r) => (used = r))).status).toBe(200);
    const stored = await listed(token);
    expect(stored).toHaveLength(1);
    expect((await keys(token, { action: "enroll_verify", response: used })).status).toBe(403);
    const someoneElse = await person("pk-three-b");
    expect((await keys(someoneElse, { action: "enroll_verify", response: used })).status).toBe(403);
    expect(await listed(token)).toEqual(stored);
    expect(await listed(someoneElse)).toEqual([]);
    expect(await auditOf("passkey.enroll")).toHaveLength(1);
  });

  async function threeKeys(token: string): Promise<[Key, Key, Key]> {
    const first = await enroll(token);
    return [first, await enroll(token, first), await enroll(token, first)];
  }

  it("PK-04: a key removed with another key can no longer approve", async () => {
    const token = await person("pk-four");
    const [lost, kept] = await threeKeys(token);
    const { POST: review } = await import("../review/route");
    const { loadPendingExecution } = await import("clawql-api");
    const orgHome = path.join(home, "orgs", ORG);
    const ask = (body: Record<string, unknown>) =>
      review(
        managedRequest(token, {
          method: "POST",
          host: "localhost:3040",
          body: JSON.stringify({ kind: "change", decision: "approve", ...body }),
        })
      ).then(answer);
    async function approveWith(key: Key): Promise<[number, string | undefined]> {
      const id = await parkHighRiskChange(orgHome);
      const challenged = await ask({ action: "approve_challenge", id });
      expect(challenged.status, JSON.stringify(challenged.body)).toBe(200);
      const done = await ask({
        id,
        approvalProof: { method: "webauthn", response: assertWith(key, challenged.body.challenge) },
      });
      return [done.status, (await loadPendingExecution(id, orgHome))?.status];
    }
    const [before, statusBefore] = await approveWith(lost);
    expect(before).toBe(200);
    expect(statusBefore).not.toBe("pending");

    const started = await startRevoke(token, lost);
    const revoked = await finishRevoke(token, lost, assertWith(kept, started.body.challenge));
    expect(revoked).toMatchObject({ status: 200, body: { gate: "other_passkey" } });
    expect(await listed(token)).not.toContain(lost.credentialId);

    expect(await approveWith(lost)).toEqual([403, "pending"]);
    expect((await approveWith(kept))[0]).toBe(200);
  });

  it("PK-05: a fresh sign-in can remove a key within 5 minutes and not after", async () => {
    const [target] = await threeKeys(await person("pk-five"));
    const stale = await person("pk-five", { signedInSecondsAgo: 301 });
    expect((await startRevoke(stale, target)).status).toBe(200);
    expect(await finishRevoke(stale, target)).toMatchObject({
      status: 403,
      body: { error: expect.stringMatching(/sign in again/i) },
    });
    expect(await listed(stale)).toContain(target.credentialId);

    const recent = await person("pk-five", { signedInSecondsAgo: 290 });
    expect(await finishRevoke(recent, target)).toMatchObject({
      status: 200,
      body: { gate: "fresh_sign_in" },
    });
    expect(await listed(recent)).not.toContain(target.credentialId);
  });

  it("PK-06: a key cannot confirm its own removal, and the attempt is audited", async () => {
    // Signed in long ago, so the key is the only proof on offer.
    const [target] = await threeKeys(await person("pk-six"));
    const token = await person("pk-six", { signedInSecondsAgo: 3_000 });
    const started = await startRevoke(token, target);
    const offered = (started.body.options as { allowCredentials: { id: string }[] })
      .allowCredentials;
    expect(offered.map((c) => c.id)).not.toContain(target.credentialId);
    const refused = await finishRevoke(token, target, assertWith(target, started.body.challenge));
    expect(refused.status).toBe(403);
    expect(await listed(token)).toHaveLength(3);
    expect(await auditOf("passkey.revoke")).toMatchObject([
      {
        actor: "pk-six@example.com",
        outcome: "Blocked — the key being removed cannot confirm its own removal",
        tone: "warn",
      },
    ]);
  });

  it("PK-08: a removal challenge works once and not after 5 minutes", async () => {
    const [a, b] = await threeKeys(await person("pk-eight"));
    const token = await person("pk-eight", { signedInSecondsAgo: 3_000 });
    const extra = await enroll(token, b);

    const started = await startRevoke(token, a);
    const late = assertWith(b, started.body.challenge);
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 5 * 60_000 + 1_000);
    expect((await finishRevoke(token, a, late)).status).toBe(403);
    clock.mockRestore();
    expect(await listed(token)).toContain(a.credentialId);

    // A challenge is spent by the first attempt, even a failed one.
    const spent = await startRevoke(token, a);
    const good = assertWith(b, spent.body.challenge);
    expect((await finishRevoke(token, a, corruptAssertionSignature(good))).status).toBe(403);
    expect((await finishRevoke(token, a, good)).status).toBe(403);
    expect(await listed(token)).toContain(a.credentialId);

    const again = await startRevoke(token, a);
    const proof = assertWith(b, again.body.challenge);
    expect((await finishRevoke(token, a, proof)).status).toBe(200);
    // Same challenge again, for the same key and for a different one.
    expect((await finishRevoke(token, a, proof)).status).toBe(404);
    expect((await finishRevoke(token, extra, proof)).status).toBe(403);
    expect(await listed(token)).toContain(extra.credentialId);
  });

  it("PK-09: losing every key: other admins are emailed, the reset waits, and two new keys are added", async () => {
    Object.assign(process.env, {
      CLAWQL_SUPPORT_RECOVERY_TOKEN: "support-recovery-token",
      CLAWQL_EMAIL_PROVIDER: "resend",
      CLAWQL_EMAIL_DRY_RUN: "0",
      CLAWQL_EMAIL_RESEND_API_KEY: "re_test",
    });
    const sent: { to: string; text: string }[] = [];
    let providerWorks = true;
    const network = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== "https://api.resend.com/emails") return network(input, init);
      const mail = JSON.parse(String(init?.body)) as { to: string[]; text: string };
      sent.push({ to: mail.to[0]!, text: mail.text });
      if (!providerWorks) return new Response("down", { status: 503 });
      return Response.json({ id: "re_1" });
    });
    await person("other-admin", { orgRole: "billing_admin" });
    await person("bystander");
    const token = await person("lost-keys", { orgRole: "billing_admin" });
    const lost = await enroll(token);
    await enroll(token, lost);

    const { POST } = await import("../passkey-recovery/route");
    const recovery = (bearer: string, body: Record<string, unknown>) =>
      POST(
        managedRequest(bearer, {
          method: "POST",
          host: "localhost:3040",
          body: JSON.stringify(body),
        })
      ).then(answer);
    providerWorks = false;
    const unsent = await recovery(token, { action: "request", reason: "provider is down" });
    expect(unsent.body.request).toMatchObject({ noticeCount: 3, noticesSent: 0 });
    const { id: unsentId } = unsent.body.request as { id: string };
    expect((await recovery(token, { action: "cancel", requestId: unsentId })).status).toBe(200);
    providerWorks = true;
    sent.length = 0;

    const requested = await recovery(token, { action: "request", reason: "lost both my keys" });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    const request = requested.body.request as Record<string, unknown>;
    expect(sent.map((m) => m.to).sort()).toEqual([
      "lost-keys@example.com",
      "other-admin@example.com",
      "wire-admin@example.test",
    ]);
    expect(request).toMatchObject({ noticeCount: 3, noticesSent: 3 });
    for (const mail of sent) {
      expect(mail.text).toContain(String(request.id));
      expect(mail.text).toContain(String(request.holdUntil));
      expect(mail.text).toMatch(/cancel/i);
    }

    const complete = () =>
      recovery("support-recovery-token", { action: "complete", orgId: ORG, requestId: request.id });
    expect(await complete()).toMatchObject({ status: 409, body: { code: "hold_active" } });
    expect(await listed(token)).toHaveLength(2);

    const afterHold = Date.parse(String(request.holdUntil)) + 1_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(afterHold);
    expect(await complete()).toMatchObject({ status: 200, body: { removed: 2 } });
    clock.mockRestore();
    expect(await listed(token)).toEqual([]);

    const first = await enroll(token);
    const second = await enroll(token, first);
    expect(await listed(token)).toEqual([first.credentialId, second.credentialId].sort());
    expect((await auditOf("passkey.recovery.request")).map((e) => e.outcome)).toEqual([
      expect.stringContaining("3 notices recorded, 3 sent"),
      expect.stringContaining("3 notices recorded, 0 sent"),
    ]);
    expect(await auditOf("passkey.recovery.complete")).toHaveLength(1);
  });
});

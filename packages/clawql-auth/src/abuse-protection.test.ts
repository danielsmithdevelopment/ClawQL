import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AbuseProtectionLive,
  AbuseProtectionService,
  assertEmailNotDisposableEffect,
  canonicalAbuseEmailKey,
  checkPasswordLoginProtectionEffect,
  clearPasswordLoginFailuresEffect,
  consumeAbuseWindowEffect,
  createInMemoryPasswordThrottleStore,
  DEFAULT_PASSWORD_THROTTLE_IP_MAX_FAILURES,
  isDisposableEmailDomain,
  passwordThrottleConfig,
  recordPasswordLoginFailureEffect,
  resetAbuseProtectionStateForTests,
} from "./abuse-protection.js";

describe("abuse protection", () => {
  beforeEach(() => {
    resetAbuseProtectionStateForTests();
  });

  it("blocks known throwaway email domains and their subdomains (case-insensitive)", async () => {
    expect(isDisposableEmailDomain("User@MAILINATOR.COM", {})).toBe(true);
    expect(isDisposableEmailDomain("foo@sub.guerrillamail.com", {})).toBe(true);
    expect(isDisposableEmailDomain("alice@yopmail.com", {})).toBe(true);
    expect(isDisposableEmailDomain("alice@acme.com", {})).toBe(false);

    const err = await Effect.runPromise(
      assertEmailNotDisposableEffect("ThrowAway@Mailinator.COM", {}).pipe(Effect.flip)
    );
    expect(err.code).toBe("disposable_email_blocked");

    const ok = await Effect.runPromise(assertEmailNotDisposableEffect("Alice@Example.COM", {}));
    expect(ok).toBe("alice@example.com");
  });

  it("supports CLAWQL_EXTRA_BLOCKED_EMAIL_DOMAINS and CLAWQL_ALLOW_DISPOSABLE_EMAILS", () => {
    expect(
      isDisposableEmailDomain("user@custom-burner.test", {
        CLAWQL_EXTRA_BLOCKED_EMAIL_DOMAINS: "custom-burner.test,other.invalid",
      })
    ).toBe(true);
    expect(
      isDisposableEmailDomain("user@mailinator.com", {
        CLAWQL_ALLOW_DISPOSABLE_EMAILS: "1",
      })
    ).toBe(false);
  });

  it("normalizes plus-tagged and mixed-case emails into one abuse bucket", () => {
    expect(canonicalAbuseEmailKey("Alice+Signup1@Example.COM")).toBe("alice@example.com");
    expect(canonicalAbuseEmailKey("ALICE+signup2@example.com")).toBe("alice@example.com");
    expect(canonicalAbuseEmailKey("not-an-email")).toBeNull();
  });

  it("rate-limits bursts of sign-ups from one IP or normalized address", async () => {
    const now = 1_700_000_000_000;
    const key = canonicalAbuseEmailKey("Alice+1@Example.COM")!;
    for (let i = 0; i < 3; i += 1) {
      await Effect.runPromise(
        consumeAbuseWindowEffect({
          scope: "signup",
          key,
          limit: 3,
          windowMs: 60_000,
          nowMs: now + i * 100,
          env: {},
        })
      );
    }
    const blocked = await Effect.runPromise(
      consumeAbuseWindowEffect({
        scope: "signup",
        key: canonicalAbuseEmailKey("ALICE+4@example.com")!,
        limit: 3,
        windowMs: 60_000,
        nowMs: now + 500,
        env: {},
      }).pipe(Effect.flip)
    );
    expect(blocked.code).toBe("signup_rate_limited");
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(59);

    const recovered = await Effect.runPromise(
      consumeAbuseWindowEffect({
        scope: "signup",
        key,
        limit: 3,
        windowMs: 60_000,
        nowMs: now + 61_000,
        env: {},
      })
    );
    expect(recovered.remaining).toBe(2);
  });

  it("locks out (email, attackerIp) after 5 failures without locking out the real owner from ownerIp (email-only slow-down)", async () => {
    const now = 1_700_000_000_000;
    const env = {};
    expect(passwordThrottleConfig(env).maxIpFailuresBeforeLockout).toBeGreaterThanOrEqual(50);
    expect(DEFAULT_PASSWORD_THROTTLE_IP_MAX_FAILURES).toBeGreaterThanOrEqual(50);

    for (let i = 0; i < 5; i += 1) {
      await Effect.runPromise(
        recordPasswordLoginFailureEffect({
          email: "Alice@Example.COM",
          clientIp: "198.51.100.77",
          nowMs: now + i * 100,
          env,
        })
      );
    }

    // Attacker IP + Alice's email is hard-locked out.
    const attackerBlocked = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "alice@example.com",
        clientIp: "198.51.100.77",
        nowMs: now + 1_000,
        env,
      }).pipe(Effect.flip)
    );
    expect(attackerBlocked.code).toBe("password_throttled");
    expect(attackerBlocked.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Real owner signing in from Owner IP is NOT locked out — only receives a progressive slow-down delay.
    const ownerCheck = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "alice@example.com",
        clientIp: "203.0.113.5",
        nowMs: now + 1_000,
        env,
      })
    );
    expect(ownerCheck.pairFailures).toBe(0);
    expect(ownerCheck.emailFailures).toBe(5);
    expect(ownerCheck.slowdownMs).toBeGreaterThanOrEqual(250);

    // Colleague behind the same office NAT IP (198.51.100.77) signing into a different account is NOT locked out!
    const colleagueCheck = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "bob@example.com",
        clientIp: "198.51.100.77",
        nowMs: now + 1_000,
        env,
      })
    );
    expect(colleagueCheck.pairFailures).toBe(0);
    expect(colleagueCheck.ipFailures).toBe(5);
    expect(colleagueCheck.slowdownMs).toBe(0);

    // Successful owner sign-in clears email + owner-pair counters.
    await Effect.runPromise(
      clearPasswordLoginFailuresEffect({
        email: "alice@example.com",
        clientIp: "203.0.113.5",
        env,
      })
    );
    const afterClear = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "alice@example.com",
        clientIp: "203.0.113.5",
        nowMs: now + 2_000,
        env,
      })
    );
    expect(afterClear.slowdownMs).toBe(0);
    expect(afterClear.emailFailures).toBe(0);
  });

  it("enforces high per-IP threshold (>=50) so typos never lock out an office NAT, while floods are blocked", async () => {
    const now = 1_700_000_000_000;
    const officeIp = "198.51.100.200";

    // 49 failed logins spread across colleagues behind one office IP stay allowed.
    for (let i = 0; i < 49; i += 1) {
      await Effect.runPromise(
        recordPasswordLoginFailureEffect({
          email: `user${i}@office.test`,
          clientIp: officeIp,
          nowMs: now + i * 10,
          env: {},
        })
      );
    }
    const stillAllowed = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "fresh-user@office.test",
        clientIp: officeIp,
        nowMs: now + 1_000,
        env: {},
      })
    );
    expect(stillAllowed.ipFailures).toBe(49);

    // 50th failure from that IP hits the IP flood cap.
    await Effect.runPromise(
      recordPasswordLoginFailureEffect({
        email: "user49@office.test",
        clientIp: officeIp,
        nowMs: now + 1_100,
        env: {},
      })
    );
    const ipLocked = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "fresh-user@office.test",
        clientIp: officeIp,
        nowMs: now + 1_200,
        env: {},
      }).pipe(Effect.flip)
    );
    expect(ipLocked.code).toBe("password_throttled");
  });

  it("shares failed-password counters across two independent server instances via a shared store", async () => {
    const now = 1_700_000_000_000;
    const sharedStore = createInMemoryPasswordThrottleStore();

    // Server A records 3 invalid-credentials failures; Server B records 2 more (total 5).
    for (let i = 0; i < 3; i += 1) {
      await Effect.runPromise(
        recordPasswordLoginFailureEffect({
          email: "shared@company.test",
          clientIp: "198.51.100.55",
          nowMs: now + i * 10,
          store: sharedStore,
        })
      );
    }
    // Clear process-local default store to prove Server B reads only from the shared store.
    resetAbuseProtectionStateForTests();

    for (let i = 0; i < 2; i += 1) {
      await Effect.runPromise(
        recordPasswordLoginFailureEffect({
          email: "shared@company.test",
          clientIp: "198.51.100.55",
          nowMs: now + 100 + i * 10,
          store: sharedStore,
        })
      );
    }

    // Server A sees the combined 5 failures and blocks (email, ip).
    const blockedOnServerA = await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: "shared@company.test",
        clientIp: "198.51.100.55",
        nowMs: now + 500,
        store: sharedStore,
      }).pipe(Effect.flip)
    );
    expect(blockedOnServerA.code).toBe("password_throttled");
  });

  it("stores ONLY keyed HMAC-SHA256 bucket keys (zero plaintext email or IP) and fails closed in hosted production without a server secret", async () => {
    const now = 1_700_000_000_000;
    const rawEmail = "sensitive.alice@company.example";
    const rawIp = "198.51.100.88";
    const seenKeys: Array<{ scope: string; bucketKey: string }> = [];
    const inner = createInMemoryPasswordThrottleStore();
    const spyStore = {
      kind: "custom" as const,
      async read(arg: Parameters<typeof inner.read>[0]) {
        seenKeys.push({ scope: arg.scope, bucketKey: arg.bucketKey });
        return inner.read(arg);
      },
      async increment(arg: Parameters<typeof inner.increment>[0]) {
        seenKeys.push({ scope: arg.scope, bucketKey: arg.bucketKey });
        return inner.increment(arg);
      },
      async reset(arg: Parameters<typeof inner.reset>[0]) {
        seenKeys.push({ scope: arg.scope, bucketKey: arg.bucketKey });
        return inner.reset(arg);
      },
    };
    const envWithSecret: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "secret-alpha-0123456789abcdef0123456789",
    };

    await Effect.runPromise(
      recordPasswordLoginFailureEffect({
        email: rawEmail,
        clientIp: rawIp,
        nowMs: now,
        env: envWithSecret,
        store: spyStore,
      })
    );
    await Effect.runPromise(
      checkPasswordLoginProtectionEffect({
        email: rawEmail,
        clientIp: rawIp,
        nowMs: now + 100,
        env: envWithSecret,
        store: spyStore,
      })
    );
    await Effect.runPromise(
      clearPasswordLoginFailuresEffect({
        email: rawEmail,
        clientIp: rawIp,
        env: envWithSecret,
        store: spyStore,
      })
    );

    expect(seenKeys.length).toBeGreaterThanOrEqual(8);
    for (const row of seenKeys) {
      expect(row.bucketKey).toMatch(/^hmac_v1:[0-9a-f]{64}$/);
      expect(row.bucketKey).not.toContain(rawEmail);
      expect(row.bucketKey).not.toContain(rawIp);
      expect(row.bucketKey).not.toContain("sensitive.alice");
    }

    // Different server secret produces a different keyed HMAC digest.
    const seenOther: string[] = [];
    await Effect.runPromise(
      recordPasswordLoginFailureEffect({
        email: rawEmail,
        clientIp: rawIp,
        nowMs: now,
        env: {
          ...envWithSecret,
          CLAWQL_RATE_LIMIT_HMAC_SECRET: "secret-beta-fedcba9876543210fedcba987654",
        },
        store: {
          ...inner,
          async increment(arg) {
            seenOther.push(arg.bucketKey);
            return inner.increment(arg);
          },
        },
      })
    );
    expect(seenOther[0]).toMatch(/^hmac_v1:[0-9a-f]{64}$/);
    expect(seenOther[0]).not.toBe(seenKeys[0]!.bucketKey);

    // Hosted mode without CLAWQL_RATE_LIMIT_HMAC_SECRET MUST fail closed even if
    // CLAWQL_CONNECTION_SECRETS_KEY, CLAWQL_SESSION_SECRET, or CLAWQL_SUPABASE_JWT_SECRET are set!
    await expect(
      Effect.runPromise(
        recordPasswordLoginFailureEffect({
          email: rawEmail,
          clientIp: rawIp,
          nowMs: now,
          env: {
            NODE_ENV: "production",
            CLAWQL_MANAGED_MULTI_TENANT: "1",
            CLAWQL_CONNECTION_SECRETS_KEY: "0".repeat(64),
            CLAWQL_SESSION_SECRET: "s".repeat(64),
            CLAWQL_SUPABASE_JWT_SECRET: "j".repeat(64),
          },
          store: inner,
        })
      )
    ).rejects.toThrow(/CLAWQL_RATE_LIMIT_HMAC_SECRET/);
  });

  it("provides AbuseProtectionService Live layer", async () => {
    const normalized = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* AbuseProtectionService;
        return yield* svc.assertEmailNotDisposable("Bob@Company.IO", {});
      }).pipe(Effect.provide(AbuseProtectionLive))
    );
    expect(normalized).toBe("bob@company.io");
  });
});

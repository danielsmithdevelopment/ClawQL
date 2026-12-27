import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AbuseProtectionLive,
  AbuseProtectionService,
  assertEmailNotDisposableEffect,
  canonicalAbuseEmailKey,
  checkPasswordThrottleEffect,
  clearPasswordFailuresEffect,
  consumeAbuseWindowEffect,
  isDisposableEmailDomain,
  recordPasswordFailureEffect,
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

    // After the window elapses, requests are allowed again.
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

  it("progressively throttles repeated failed password attempts and clears on success", async () => {
    const now = 1_700_000_000_000;
    const env = {
      CLAWQL_PASSWORD_THROTTLE_MAX_FAILURES: "3",
      CLAWQL_PASSWORD_THROTTLE_BASE_SEC: "30",
    };

    await Effect.runPromise(recordPasswordFailureEffect({ key: "email:a@b.com", nowMs: now, env }));
    await Effect.runPromise(
      recordPasswordFailureEffect({ key: "email:a@b.com", nowMs: now + 100, env })
    );
    // Below threshold: not throttled yet.
    await Effect.runPromise(
      checkPasswordThrottleEffect({ key: "email:a@b.com", nowMs: now + 200, env })
    );

    // 3rd failure triggers 30s lockout.
    await Effect.runPromise(
      recordPasswordFailureEffect({ key: "email:a@b.com", nowMs: now + 300, env })
    );
    const err = await Effect.runPromise(
      checkPasswordThrottleEffect({ key: "email:a@b.com", nowMs: now + 1_000, env }).pipe(
        Effect.flip
      )
    );
    expect(err.code).toBe("password_throttled");
    expect(err.retryAfterSec).toBeGreaterThanOrEqual(29);

    // Clearing after successful sign-in lifts the counter.
    await Effect.runPromise(clearPasswordFailuresEffect("email:a@b.com"));
    await Effect.runPromise(
      checkPasswordThrottleEffect({ key: "email:a@b.com", nowMs: now + 1_500, env })
    );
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

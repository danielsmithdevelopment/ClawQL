import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  enrollApproveCredentialEffect,
  issueApproveChallengeEffect,
  issueEnrollChallengeEffect,
  issueRevokeChallengeEffect,
  listApproveCredentialsEffect,
  recentAuthSatisfied,
  revokeApproveCredentialEffect,
  verifyAndRevokeCredentialEffect,
  wouldViolateTwoKeyRule,
} from "./approve-webauthn";

describe("approve-webauthn store", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-approve-wa-"));
    env = { ...process.env, CLAWQL_HOME: home };
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("refuses a challenge when the user has no passkey", async () => {
    const exit = await Effect.runPromiseExit(
      issueApproveChallengeEffect({
        userId: "user_1",
        reviewId: "pex_1",
        kind: "change",
        decision: "approve",
        changeHash: "hash_abc",
        rpId: "localhost",
        env,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("issues a challenge after enroll and lists the credential", async () => {
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "user_1",
          credentialId: "cred_abc",
          publicKeyBase64Url: Buffer.from("not-a-real-key").toString("base64url"),
          counter: 0,
          label: "YubiKey",
          canApprove: true,
        },
        env,
      ),
    );
    const listed = await Effect.runPromise(listApproveCredentialsEffect("user_1", env));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.credentialId).toBe("cred_abc");

    const challenge = await Effect.runPromise(
      issueApproveChallengeEffect({
        userId: "user_1",
        reviewId: "pex_1",
        kind: "change",
        decision: "approve",
        changeHash: "hash_abc",
        rpId: "localhost",
        env,
      }),
    );
    expect(challenge.challenge.length).toBeGreaterThan(8);
    expect(challenge.options).toBeTruthy();
  });

  it("refuses first passkey enroll without recent sign-in (BB2)", async () => {
    const exit = await Effect.runPromiseExit(
      issueEnrollChallengeEffect({
        userId: "user_new",
        userName: "new@example.com",
        displayName: "New",
        rpId: "localhost",
        authTimeSec: Math.floor(Date.now() / 1000) - 3600,
        env,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("refuses additional enroll without an existing-passkey gate (BB2)", async () => {
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "user_1",
          credentialId: "cred_existing",
          publicKeyBase64Url: Buffer.from("not-a-real-key").toString("base64url"),
          counter: 0,
          canApprove: true,
        },
        env,
      ),
    );
    const exit = await Effect.runPromiseExit(
      issueEnrollChallengeEffect({
        userId: "user_1",
        userName: "a@example.com",
        displayName: "A",
        rpId: "localhost",
        env,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("accepts recent auth_time for first-key gating", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(recentAuthSatisfied(now - 30, 300, now)).toBe(true);
    expect(recentAuthSatisfied(now - 400, 300, now)).toBe(false);
    expect(recentAuthSatisfied(undefined, 300, now)).toBe(false);
  });

  it("blocks revoke that would leave fewer than two approver keys", async () => {
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "user_1",
          credentialId: "cred_a",
          publicKeyBase64Url: Buffer.from("a").toString("base64url"),
          counter: 0,
          canApprove: true,
        },
        env,
      ),
    );
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "user_1",
          credentialId: "cred_b",
          publicKeyBase64Url: Buffer.from("b").toString("base64url"),
          counter: 0,
          canApprove: true,
        },
        env,
      ),
    );
    const listed = await Effect.runPromise(listApproveCredentialsEffect("user_1", env));
    expect(wouldViolateTwoKeyRule(listed, "user_1", "cred_a")).toBe(true);

    const challengeExit = await Effect.runPromiseExit(
      issueRevokeChallengeEffect({
        userId: "user_1",
        credentialId: "cred_a",
        rpId: "localhost",
        env,
      }),
    );
    expect(challengeExit._tag).toBe("Failure");

    const revokeExit = await Effect.runPromiseExit(
      verifyAndRevokeCredentialEffect({
        userId: "user_1",
        email: "a@example.com",
        orgId: "org_test",
        credentialId: "cred_a",
        rpId: "localhost",
        origin: "http://localhost",
        authTimeSec: Math.floor(Date.now() / 1000),
        env,
      }),
    );
    expect(revokeExit._tag).toBe("Failure");
    const still = await Effect.runPromise(listApproveCredentialsEffect("user_1", env));
    expect(still).toHaveLength(2);
  });

  it("revokes after fresh sign-in when three approver keys exist", async () => {
    for (const id of ["cred_a", "cred_b", "cred_c"] as const) {
      await Effect.runPromise(
        enrollApproveCredentialEffect(
          {
            subjectId: "user_1",
            credentialId: id,
            publicKeyBase64Url: Buffer.from(id).toString("base64url"),
            counter: 0,
            label: id,
            canApprove: true,
          },
          env,
        ),
      );
    }

    const challenge = await Effect.runPromise(
      issueRevokeChallengeEffect({
        userId: "user_1",
        credentialId: "cred_a",
        rpId: "localhost",
        env,
      }),
    );
    expect(challenge.challenge.length).toBeGreaterThan(8);
    expect(challenge.freshSignInAccepted).toBe(true);
    const allow = challenge.options.allowCredentials as Array<{ id: string }> | undefined;
    expect(allow?.some((c) => c.id === "cred_a")).toBe(false);
    expect(allow?.some((c) => c.id === "cred_b" || c.id === "cred_c")).toBe(true);

    const result = await Effect.runPromise(
      verifyAndRevokeCredentialEffect({
        userId: "user_1",
        email: "a@example.com",
        orgId: "org_test",
        credentialId: "cred_a",
        rpId: "localhost",
        origin: "http://localhost",
        authTimeSec: Math.floor(Date.now() / 1000),
        env,
      }),
    );
    expect(result.gate).toBe("fresh_sign_in");
    expect(result.revoked.credentialId).toBe("cred_a");

    const remaining = await Effect.runPromise(listApproveCredentialsEffect("user_1", env));
    expect(remaining.map((c) => c.credentialId).sort()).toEqual(["cred_b", "cred_c"]);

    const { listSupportAuditRuntimeEffect } = await import("./live/impersonation");
    const audit = await Effect.runPromise(listSupportAuditRuntimeEffect("org_test", env));
    expect(
      audit.some(
        (e) =>
          e.action === "passkey.revoke" &&
          /Revoked passkey/i.test(e.outcome) &&
          e.actor === "a@example.com",
      ),
    ).toBe(true);
  });

  it("revokeApproveCredentialEffect removes the credential from the store", async () => {
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "user_1",
          credentialId: "cred_x",
          publicKeyBase64Url: Buffer.from("x").toString("base64url"),
          counter: 0,
          canApprove: true,
        },
        env,
      ),
    );
    await Effect.runPromise(
      revokeApproveCredentialEffect(
        { subjectId: "user_1", credentialId: "cred_x" },
        env,
      ),
    );
    const listed = await Effect.runPromise(listApproveCredentialsEffect("user_1", env));
    expect(listed).toHaveLength(0);
  });
});

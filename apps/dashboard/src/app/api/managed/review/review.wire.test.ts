/**
 * D6b Part B — dashboard approve route wire rows DB1–DB5, DB8 (soft), DB9.
 * @see docs/security/dynamic-pass-d6-wire-surfaces.md
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  parkHighRiskChange,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import {
  corruptAssertionSignature,
  createSoftAuthenticator,
} from "@/test-utils/soft-webauthn";
import { Effect } from "effect";
import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";

const ORG_A = "org_wire_a";
const ORG_B = "org_wire_b";

describe("D6b dashboard review wire (DB1–DB5, DB8, DB9)", () => {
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
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    await provisionInternalWireOrg(ORG_A, ORG_B);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function register(
    token: string,
    user: {
      id: string;
      email: string;
      app_metadata?: Record<string, unknown>;
      user_metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    stub.users.set(token, {
      id: user.id,
      email: user.email,
      app_metadata: user.app_metadata ?? {},
      user_metadata: user.user_metadata ?? {},
    });
    const orgId = typeof user.app_metadata?.org_id === "string" ? user.app_metadata.org_id : "";
    if (orgId) {
      await ensureInternalWireMember({ orgId, userId: user.id, email: user.email });
    }
  }

  it("DB1) role/org only in user_metadata → 403 (AA1 + BB1)", async () => {
    const token = "tok-db1";
    await register(token, {
      id: "user-db1",
      email: "forge@example.com",
      app_metadata: {},
      user_metadata: {
        role: "Org admin",
        org_id: ORG_A,
        org_name: "Forged",
      },
    });
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: "pex_missing",
          kind: "change",
          decision: "approve",
          approvalProof: { method: "webauthn", response: { id: "x" } },
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Organization membership required/i);
  });

  it("DB2) Member (not Approver) → 403 Approver role required", async () => {
    const token = "tok-db2";
    await register(token, {
      id: "user-db2",
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG_A, org_name: "A" },
    });
    const execId = await parkHighRiskChange(home);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: execId,
          kind: "change",
          decision: "approve",
          approvalProof: { method: "webauthn", response: { id: "x" } },
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Approver role required/i);
    const { loadPendingExecution } = await import("clawql-api");
    const still = await loadPendingExecution(execId, home);
    expect(still?.status).toBe("pending");
  });

  it("DB3) Approver without approvalProof → 403 Passkey required", async () => {
    const token = "tok-db3";
    await register(token, {
      id: "user-db3",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const execId = await parkHighRiskChange(home);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: execId,
          kind: "change",
          decision: "approve",
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Passkey required/i);
    const { loadPendingExecution } = await import("clawql-api");
    expect((await loadPendingExecution(execId, home))?.status).toBe("pending");
  });

  it("DB4) AA2 — NFC / string / signature-only proofs → 403", async () => {
    const token = "tok-db4";
    await register(token, {
      id: "user-db4",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const execId = await parkHighRiskChange(home);
    const { POST } = await import("./route");
    for (const approvalProof of [
      { method: "nfc_security_key", attestation: "raw-attestation-blob" },
      "session_hmac_blob",
      { signature: "deadbeef", credentialId: "cred-1" },
    ]) {
      const res = await POST(
        managedRequest(token, {
          method: "POST",
          body: JSON.stringify({
            id: execId,
            kind: "change",
            decision: "approve",
            approvalProof,
          }),
        })
      );
      expect(res.status, JSON.stringify(approvalProof)).toBe(403);
      const body = (await res.json()) as { error?: string };
      expect(body.error ?? "").toMatch(/Passkey required|WebAuthn/i);
    }
    const { loadPendingExecution } = await import("clawql-api");
    expect((await loadPendingExecution(execId, home))?.status).toBe("pending");
  });

  it("DB5) Approver org A vs deploy CLAWQL_MANAGED_ORG_ID=B → 403", async () => {
    process.env.CLAWQL_MANAGED_ORG_ID = ORG_B;
    const token = "tok-db5";
    await register(token, {
      id: "user-db5",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: "pex_x",
          kind: "change",
          decision: "approve",
          approvalProof: { method: "webauthn", response: { id: "x" } },
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Organization mismatch/i);
  });

  it("DB8) Approver + software-authenticator WebAuthn assertion → approve succeeds (Y2)", async () => {
    const token = "tok-db8";
    const userId = "user-db8";
    await register(token, {
      id: userId,
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG_A,
        },
        process.env
      )
    );
    const execId = await parkHighRiskChange(home);
    const { POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "approve_challenge",
          id: execId,
          kind: "change",
          decision: "approve",
        }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challengeBody = (await challengeRes.json()) as { challenge?: string };
    expect(challengeBody.challenge).toBeTruthy();
    const assertion = soft.signAssertion({
      challenge: challengeBody.challenge!,
      rpId: "localhost",
      origin: "http://127.0.0.1:3040",
      counter: 1,
    });
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: execId,
          kind: "change",
          decision: "approve",
          approvalProof: { method: "webauthn", response: assertion },
        }),
      })
    );
    expect(res.status).toBe(200);
    const { loadPendingExecution } = await import("clawql-api");
    const after = await loadPendingExecution(execId, home);
    expect(after?.status).not.toBe("pending");
  });

  it("VLT-19: a source an agent proposes waits in Review; approving adds it and declining does not", async () => {
    const token = "tok-vlt19";
    const userId = "user-vlt19";
    await register(token, {
      id: userId,
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG_A,
        },
        process.env
      )
    );
    const { proposeSourceEffect } = await import("clawql-api/sources");
    const spec = {
      openapi: "3.0.0",
      info: { title: "Pets", version: "1" },
      servers: [{ url: "https://1.1.1.1" }],
      paths: { "/pets": { get: { operationId: "listPets", responses: { "200": {} } } } },
    };
    // Public addresses, so the server-request check needs no DNS. Nothing is fetched from them.
    const propose = async (host: string): Promise<string> => {
      const proposed = await Effect.runPromise(
        proposeSourceEffect({
          url: `https://${host}/openapi.json`,
          dryRun: false,
          home,
          proposedBy: { kind: "agent", id: "agent-1" },
          unsafeFetchForTests: async () =>
            new Response(JSON.stringify(spec), {
              headers: { "content-type": "application/json" },
            }),
        })
      );
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
      return proposed.proposalId!;
    };
    const review = await import("./route");
    const { GET: listConnections } = await import("../connections/route");
    const connections = async () => {
      const res = await listConnections(managedRequest(token, { method: "GET" }));
      const body = (await res.json()) as { connections: { name: string; status: string }[] };
      return body.connections.map((c) => c.status);
    };
    const waiting = async () => {
      const res = await review.GET(managedRequest(token, { method: "GET" }));
      const body = (await res.json()) as { items: { id: string; kind: string }[] };
      return body.items.filter((item) => item.kind === "source").map((item) => item.id);
    };
    const decide = (body: Record<string, unknown>) =>
      review.POST(managedRequest(token, { method: "POST", body: JSON.stringify(body) }));

    const declined = await propose("1.1.1.1");
    expect(await waiting()).toEqual([declined]);
    expect(await connections()).toEqual(["waiting-review"]);
    const decline = await decide({ id: declined, kind: "source", decision: "decline" });
    expect(decline.status).toBe(200);
    expect(await waiting()).toEqual([]);
    expect(await connections()).toEqual([]);

    const approved = await propose("1.0.0.1");
    const challengeRes = await decide({
      action: "approve_challenge",
      id: approved,
      kind: "source",
      decision: "approve",
    });
    const { challenge } = (await challengeRes.json()) as { challenge: string };
    const approve = await decide({
      id: approved,
      kind: "source",
      decision: "approve",
      approvalProof: {
        method: "webauthn",
        response: soft.signAssertion({
          challenge,
          rpId: "localhost",
          origin: "http://127.0.0.1:3040",
          counter: 1,
        }),
      },
    });
    expect(approve.status, await approve.clone().text()).toBe(200);
    expect(await waiting()).toEqual([]);
    expect(await connections()).toEqual(["connected"]);
  });

  it("DB10) well-formed assertion with bad signature → 403; still pending (Y2)", async () => {
    const token = "tok-db10";
    const userId = "user-db10";
    await register(token, {
      id: userId,
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG_A, org_name: "A" },
    });
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG_A,
        },
        process.env
      )
    );
    const execId = await parkHighRiskChange(home);
    const { POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "approve_challenge",
          id: execId,
          kind: "change",
          decision: "approve",
        }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challengeBody = (await challengeRes.json()) as { challenge?: string };
    const good = soft.signAssertion({
      challenge: challengeBody.challenge!,
      rpId: "localhost",
      origin: "http://127.0.0.1:3040",
      counter: 1,
    });
    const bad = corruptAssertionSignature(good);
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          id: execId,
          kind: "change",
          decision: "approve",
          approvalProof: { method: "webauthn", response: bad },
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Passkey assertion failed|WebAuthn/i);
    const { loadPendingExecution } = await import("clawql-api");
    expect((await loadPendingExecution(execId, home))?.status).toBe("pending");
  });

  it("DB9) V1 — production managed refuses harness flags; e2e-passkey rejected", async () => {
    const {
      assertNoProdManagedHarnessFlagsSync,
      isProdManagedConsole,
    } = await import("@/lib/managed/prod-harness-refuse");
    const { isE2eApprovalProof } = await import("@/lib/api-auth");

    const prodManaged = {
      NODE_ENV: "production",
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_E2E_HARNESS: "1",
    };
    expect(isProdManagedConsole(prodManaged)).toBe(true);
    expect(() => assertNoProdManagedHarnessFlagsSync(prodManaged)).toThrow(
      /CLAWQL_E2E_HARNESS|production managed/i
    );
    expect(() =>
      assertNoProdManagedHarnessFlagsSync({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    ).toThrow(/CLAWQL_MANAGED_AUTH_MOCK/i);
    expect(() =>
      assertNoProdManagedHarnessFlagsSync({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_DESKTOP_MANAGED_FIXTURE: "1",
      })
    ).toThrow(/CLAWQL_DESKTOP_MANAGED_FIXTURE/i);

    const prevNode = process.env.NODE_ENV;
    const prevE2e = process.env.CLAWQL_E2E_HARNESS;
    try {
      process.env.NODE_ENV = "production";
      process.env.CLAWQL_E2E_HARNESS = "1";
      expect(isE2eApprovalProof("e2e-passkey")).toBe(false);
    } finally {
      if (prevNode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNode;
      if (prevE2e === undefined) delete process.env.CLAWQL_E2E_HARNESS;
      else process.env.CLAWQL_E2E_HARNESS = prevE2e;
    }
  });
});

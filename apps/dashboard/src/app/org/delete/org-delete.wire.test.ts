/**
 * Managed org delete gate — WebAuthn required; pinVerified ignored.
 */
import { createServer } from "node:http";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { runWithMcpRequestContext } from "clawql-core";
import { handleMemoryRecallToolInput } from "clawql-memory/plugin";
import { getOrg, OrgCreditsService } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import {
  enrollWirePasskey,
  filesHolding,
  startWireWorld,
  textPdf,
  WIRE_ORIGIN,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";
import { Effect } from "effect";
import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";

const ORG = "org_wire_delete";

describe("POST /org/delete wire", () => {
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
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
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
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    delete process.env.CLAWQL_E2E_HARNESS;
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerAdmin(token: string, userId = "user-delete-admin"): Promise<void> {
    stub.users.set(token, {
      id: userId,
      email: "admin@example.com",
      app_metadata: {
        role: "Org admin",
        org_id: ORG,
        org_name: "Delete Wire Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId,
      email: "admin@example.com",
      orgRole: "billing_admin",
    });
  }

  it("refuses delete when only pinVerified is set (no WebAuthn)", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-delete-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerAdmin(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ pinVerified: true }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/Passkey required/i);
  });

  it("refuses delete_challenge when sign-in is stale", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-delete-admin",
      auth_time: Math.floor(Date.now() / 1000) - 600,
    });
    await registerAdmin(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delete_challenge" }),
      })
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/sign in again/i);
  });

  it("issues delete_challenge after fresh sign-in + enrolled passkey", async () => {
    const userId = "user-delete-admin";
    const token = mintAccessTokenJwt({
      sub: userId,
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerAdmin(token, userId);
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
          orgId: ORG,
          label: "Wire delete key",
        },
        process.env
      )
    );
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delete_challenge" }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { options?: { challenge?: string } };
    expect(body.options?.challenge).toBeTruthy();
  });
});

describe("DEL-06 and DEL-09: deleting an org with a passkey", () => {
  const GONE = "org_wire_gone";
  const STAYS = "org_wire_stays";
  const REFUSED = "org_wire_refused";
  let world: WireWorld;
  let stripeCalls: string[];
  let stopStripe: () => Promise<void>;

  beforeEach(async () => {
    stripeCalls = [];
    const stripe = createServer((req, res) => {
      stripeCalls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: req.url?.split("/").pop(), object: "customer", deleted: true }));
    });
    await new Promise<void>((done) => stripe.listen(0, "127.0.0.1", done));
    stopStripe = () => new Promise((done) => stripe.close(() => done()));
    world = await startWireWorld({
      orgIds: [GONE, STAYS, REFUSED],
      env: {
        STRIPE_SECRET_KEY: "sk_test_wire_delete",
        STRIPE_API_BASE: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`,
      },
    });
  });

  afterEach(async () => {
    await world.close();
    await stopStripe();
  });

  async function admin(orgId: string, userId: string): Promise<WirePerson> {
    return world.addPerson({
      orgId,
      userId,
      name: userId,
      role: "Org admin",
      orgRole: "billing_admin",
    });
  }

  /** A document with a page picture, and an API key. */
  async function fillOrg(person: WirePerson, word: string): Promise<{ notePath: string }> {
    const memory = await import("@/app/api/managed/memory/route");
    const form = new FormData();
    form.set(
      "file",
      new File([Buffer.from(await textPdf([`Contract ${word}`]))], `${word}.pdf`, {
        type: "application/pdf",
      })
    );
    const saved = await memory.POST(
      wireRequest(person, "/api/managed/memory", { method: "POST", body: form })
    );
    expect(saved.status, await saved.clone().text()).toBe(200);
    const { notePath, originalPath } = (await saved.json()) as {
      notePath: string;
      originalPath: string;
    };
    const sha = originalPath.replace(/^Documents\/|\.pdf$/g, "");
    const pages = join(world.home, "orgs", person.orgId, "Documents", "pages", sha);
    await mkdir(pages, { recursive: true });
    await writeFile(join(pages, "page-1.png"), `picture ${word}`, "utf8");

    const keys = await import("@/app/api/managed/keys/route");
    const key = await keys.POST(
      wireJson(person, "/api/managed/keys", { name: `key-${word}`, scopes: ["mcp"] })
    );
    expect(key.status, await key.clone().text()).toBeLessThan(300);
    return { notePath };
  }

  async function deleteOrg(
    person: WirePerson,
    passkey: Awaited<ReturnType<typeof enrollWirePasskey>>
  ): Promise<Response> {
    const { POST } = await import("./route");
    const challenge = await POST(wireJson(person, "/org/delete", { action: "delete_challenge" }));
    expect(challenge.status, await challenge.clone().text()).toBe(200);
    const issued = (await challenge.json()) as { challenge: string };
    const response = passkey.signAssertion({
      challenge: issued.challenge,
      rpId: "localhost",
      origin: WIRE_ORIGIN,
      counter: 1,
    });
    return POST(
      wireJson(person, "/org/delete", { approvalProof: { method: "webauthn", response } })
    );
  }

  it("erases the org, its keys, documents and Stripe customer, issues a certificate, and leaves the admin's other org alone", async () => {
    const ana = await admin(GONE, "user-ana");
    const anaElsewhere = await admin(STAYS, "user-ana");
    const max = await world.addPerson({
      orgId: GONE,
      userId: "user-max",
      name: "Max",
      role: "Member",
    });
    const goneFile = await fillOrg(ana, "gonedocumentword");
    const staysFile = await fillOrg(anaElsewhere, "staysdocumentword");
    await runPaymentsEffect(
      OrgCreditsService.use((orgs) =>
        orgs.patchBilling({ orgId: GONE, stripeCustomerId: "cus_wire_gone" })
      ),
      process.env
    );
    const passkey = await enrollWirePasskey(ana);

    const res = await deleteOrg(ana, passkey);
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      message: string;
      deletionCertificate?: string;
      steps: Record<string, { status: string }>;
    };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ ok: true, status: "completed", message: "Deletion complete" });
    expect(body.deletionCertificate).toMatch(/^[a-f0-9]{64}$/);
    expect(stripeCalls).toEqual(["DELETE /v1/customers/cus_wire_gone"]);

    expect(await getOrg(GONE, process.env)).toBeUndefined();
    expect(await filesHolding(world.home, "gonedocumentword")).toEqual([]);
    const left = await readdir(join(world.home, "orgs", GONE), { recursive: true }).catch(() => []);
    expect(
      left.filter((name) => !["Dashboard", "Dashboard/audit-chain.jsonl"].includes(name))
    ).toEqual([]);
    const recalled = await runWithMcpRequestContext({ orgId: GONE, aiProvider: "local" }, () =>
      handleMemoryRecallToolInput({ query: "gonedocumentword", minScore: 0.05 })
    ).then(
      (r) => r.content[0]!.text,
      () => ""
    );
    expect(recalled).not.toContain(goneFile.notePath);

    const { GET } = await import("@/app/api/managed/documents/route");
    // DEL-08: a member's old sign-in is refused clearly and cannot store anything new.
    for (const person of [ana, max]) {
      const locked = await GET(wireRequest(person, "/api/managed/documents"));
      expect(locked.status).toBe(410);
      expect(await locked.json()).toMatchObject({ error: "This organization was deleted." });
    }
    const memory = await import("@/app/api/managed/memory/route");
    const form = new FormData();
    form.set("file", new File(["afterdeletionword"], "late.txt", { type: "text/plain" }));
    const late = await memory.POST(
      wireRequest(max, "/api/managed/memory", { method: "POST", body: form })
    );
    expect(late.status).toBe(410);
    expect(await filesHolding(world.home, "afterdeletionword")).toEqual([]);

    expect(await getOrg(STAYS, process.env)).toBeDefined();
    const kept = (await (
      await GET(wireRequest(anaElsewhere, "/api/managed/documents"))
    ).json()) as { documents: { notePath: string }[] };
    expect(kept.documents.map((d) => d.notePath)).toEqual([staysFile.notePath]);
    const keysRoute = await import("@/app/api/managed/keys/route");
    const keptKeys = await (
      await keysRoute.GET(wireRequest(anaElsewhere, "/api/managed/keys"))
    ).text();
    expect(keptKeys).toContain("key-staysdocumentword");
  }, 60_000);

  it("refuses an assertion signed for another challenge and deletes nothing", async () => {
    const ana = await admin(REFUSED, "user-ana");
    const { notePath } = await fillOrg(ana, "stillheredocumentword");
    const passkey = await enrollWirePasskey(ana);
    const { POST } = await import("./route");
    expect((await POST(wireJson(ana, "/org/delete", { action: "delete_challenge" }))).status).toBe(
      200
    );
    const response = passkey.signAssertion({
      challenge: Buffer.from("not the issued challenge").toString("base64url"),
      rpId: "localhost",
      origin: WIRE_ORIGIN,
      counter: 1,
    });
    const res = await POST(
      wireJson(ana, "/org/delete", { approvalProof: { method: "webauthn", response } })
    );
    expect(res.status).toBe(403);
    expect(await getOrg(REFUSED, process.env)).toBeDefined();
    expect(stripeCalls).toEqual([]);
    const { GET } = await import("@/app/api/managed/documents/route");
    const listed = (await (await GET(wireRequest(ana, "/api/managed/documents"))).json()) as {
      documents: { notePath: string }[];
    };
    expect(listed.documents.map((d) => d.notePath)).toEqual([notePath]);
  }, 60_000);
});

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  createIssuedApiKeyStore,
  issuedApiKeyStoreReadCountForTests,
  resetIssuedApiKeyStoreReadCountForTests,
} from "clawql-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  crashIssuedKeyIndexRebuildForTests,
  getClawqlGatewayAuth,
  holdIssuedKeyIndexRebuildForTests,
  resetClawqlGatewayAuthForTests,
} from "./gateway-auth.js";
import { issuedApiKeyOrgIndexPath } from "clawql-auth";
import { readJsonObjectFile } from "clawql-core";

const ISSUE_SCOPE = ["execute", "search", "memory"] as const;

const orgFolderListing = vi.hoisted(() => ({
  orgsRoot: "",
  count: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: ((path: unknown, options?: unknown) => {
      if (orgFolderListing.orgsRoot && String(path) === orgFolderListing.orgsRoot) {
        orgFolderListing.count += 1;
      }
      return actual.readdirSync(path as never, options as never);
    }) as typeof actual.readdirSync,
  };
});

describe("gateway auth issued keys for new orgs", () => {
  const dirs: string[] = [];
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_AUTH_MODE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_AUTH_API_KEY_STORE_PATH",
    "CLAWQL_API_KEYS_PATH",
    "CLAWQL_AUTH_ISSUED_API_KEYS",
    "CLAWQL_API_KEY",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();

  afterEach(() => {
    vi.useRealTimers();
    orgFolderListing.orgsRoot = "";
    orgFolderListing.count = 0;
    resetClawqlGatewayAuthForTests();
    for (const key of envKeys) {
      const previous = savedEnv.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    savedEnv.clear();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function rememberEnv(): void {
    for (const key of envKeys) {
      if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    }
  }

  function setupHome(): string {
    rememberEnv();
    resetClawqlGatewayAuthForTests();
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_AUTH_ISSUED_API_KEYS;
    delete process.env.CLAWQL_API_KEY;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    const home = mkdtempSync(join(tmpdir(), "clawql-new-org-keys-"));
    dirs.push(home);
    process.env.CLAWQL_HOME = home;
    return home;
  }

  async function issueOrgKey(
    home: string,
    orgId: string
  ): Promise<{ secret: string; keyId: string; path: string }> {
    const authDir = join(home, "orgs", orgId, "Auth");
    mkdirSync(authDir, { recursive: true });
    const path = join(authDir, "api-keys.json");
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: `user-${orgId}`,
        orgId,
        role: "operator",
        scope: [...ISSUE_SCOPE],
        label: "t03",
      })
    );
    return { secret: issued.secret, keyId: issued.record.id, path };
  }

  function resolveBearer(secret: string) {
    return getClawqlGatewayAuth().resolveClaims({ authorization: `Bearer ${secret}` });
  }

  it("accepts org B's key created after the first request and returns org B claims", async () => {
    const home = setupHome();
    const orgA = await issueOrgKey(home, "org-a");

    const first = await resolveBearer(orgA.secret);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.claims.orgId).toBe("org-a");
      expect(first.claims.tenantId).toBe("org-a");
    }

    const orgB = await issueOrgKey(home, "org-b");
    const second = await resolveBearer(orgB.secret);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.claims.orgId).toBe("org-b");
      expect(second.claims.tenantId).toBe("org-b");
      expect(second.claims.sub).toBe("user-org-b");
    }
  });

  it("accepts the first org key when auth started with no orgs", async () => {
    const home = setupHome();
    getClawqlGatewayAuth();

    const orgA = await issueOrgKey(home, "org-a");
    const claims = await resolveBearer(orgA.secret);
    expect(claims.ok).toBe(true);
    if (claims.ok) {
      expect(claims.claims.orgId).toBe("org-a");
      expect(claims.claims.tenantId).toBe("org-a");
    }
  });

  it("refuses org B's key on the next request after revoke", async () => {
    const home = setupHome();
    const orgA = await issueOrgKey(home, "org-a");
    expect((await resolveBearer(orgA.secret)).ok).toBe(true);

    const orgB = await issueOrgKey(home, "org-b");
    const accepted = await resolveBearer(orgB.secret);
    expect(accepted.ok).toBe(true);

    const store = createIssuedApiKeyStore({ path: orgB.path });
    await Effect.runPromise(store.revoke(orgB.keyId));

    const refused = await resolveBearer(orgB.secret);
    expect(refused.ok).toBe(false);
  });

  it("refuses org B's key after org B's folder is deleted", async () => {
    const home = setupHome();
    const orgA = await issueOrgKey(home, "org-a");
    expect((await resolveBearer(orgA.secret)).ok).toBe(true);

    const orgB = await issueOrgKey(home, "org-b");
    expect((await resolveBearer(orgB.secret)).ok).toBe(true);

    rmSync(join(home, "orgs", "org-b"), { recursive: true, force: true });

    const refused = await resolveBearer(orgB.secret);
    expect(refused.ok).toBe(false);
  });

  it("lists org key folders at most twice for 1000 bad keys within one second", async () => {
    const home = setupHome();
    await issueOrgKey(home, "org-a");

    orgFolderListing.orgsRoot = join(home, "orgs");
    orgFolderListing.count = 0;

    vi.useFakeTimers();
    getClawqlGatewayAuth();

    for (let i = 0; i < 1000; i += 1) {
      const presented = `cqk_${i.toString(16).padStart(16, "0")}_badsecretvalue`;
      const result = await resolveBearer(presented);
      expect(result.ok).toBe(false);
    }

    expect(orgFolderListing.count).toBeLessThanOrEqual(2);
  });

  it("one good or bad issued key reads one org store across 200 orgs", async () => {
    const home = setupHome();
    let targetSecret = "";
    let targetId = "";
    for (let i = 0; i < 200; i += 1) {
      const issued = await issueOrgKey(home, `org-${i.toString().padStart(3, "0")}`);
      if (i === 42) {
        targetSecret = issued.secret;
        targetId = issued.keyId;
      }
    }
    resetIssuedApiKeyStoreReadCountForTests();
    const accepted = await resolveBearer(targetSecret);
    expect(accepted.ok).toBe(true);
    expect(issuedApiKeyStoreReadCountForTests()).toBe(1);

    resetIssuedApiKeyStoreReadCountForTests();
    const refused = await resolveBearer(`cqk_${targetId.slice(4)}_not-the-real-secret`);
    expect(refused.ok).toBe(false);
    expect(issuedApiKeyStoreReadCountForTests()).toBe(1);
  });

  it("returns the same error as before for a wrong key", async () => {
    const home = setupHome();
    const orgA = await issueOrgKey(home, "org-a");
    expect((await resolveBearer(orgA.secret)).ok).toBe(true);

    const wrongIssued = await resolveBearer("cqk_aaaaaaaaaaaaaaaa_notarealsecret");
    expect(wrongIssued).toEqual({ ok: false, error: "Issued API key rejected" });

    const wrongPlain = await resolveBearer("not-a-key");
    expect(wrongPlain).toEqual({ ok: false, error: "Invalid or missing API key" });
  });

  it("accepts an older key after a new key is issued before the first request", async () => {
    const home = setupHome();
    const older = await issueOrgKey(home, "org-old");
    const newer = await issueOrgKey(home, "org-new");
    const acceptedOlder = await resolveBearer(older.secret);
    expect(acceptedOlder.ok).toBe(true);
    const acceptedNewer = await resolveBearer(newer.secret);
    expect(acceptedNewer.ok).toBe(true);
    const index = await readJsonObjectFile(issuedApiKeyOrgIndexPath());
    expect(index?.complete).toBe(true);
  });

  it("rebuilds again after a crash before the index is saved", async () => {
    const home = setupHome();
    const older = await issueOrgKey(home, "org-crash");
    crashIssuedKeyIndexRebuildForTests();
    const failed = await resolveBearer(older.secret);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.unavailable).toBe(true);
    const accepted = await resolveBearer(older.secret);
    expect(accepted.ok).toBe(true);
  });

  it("lets 20 requests wait for one rebuild instead of rejecting them", async () => {
    const home = setupHome();
    const older = await issueOrgKey(home, "org-wait");
    const release = holdIssuedKeyIndexRebuildForTests();
    const pending = Array.from({ length: 20 }, () => resolveBearer(older.secret));
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    const results = await Promise.all(pending);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it("keeps a key revoked when it is revoked during the rebuild", async () => {
    const home = setupHome();
    const older = await issueOrgKey(home, "org-revoke");
    await issueOrgKey(home, "org-revoke-new");
    const release = holdIssuedKeyIndexRebuildForTests();
    const pending = resolveBearer(older.secret);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const store = createIssuedApiKeyStore({ path: older.path });
    await Effect.runPromise(store.revoke(older.keyId));
    release();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.unavailable).not.toBe(true);
  });
});

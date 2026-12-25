import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { createIssuedApiKeyStore } from "clawql-auth";
import { issuedKeyOrgFromHeaders, orgIdForHostedV1 } from "./issued-key-org.js";

describe("hosted /v1 org from the API key", () => {
  it("uses the key org and ignores a different env org", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-v1-org-"));
    const storePath = join(home, "orgs", "org-a", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-a", "Auth"), { recursive: true });
    const prevHome = process.env.CLAWQL_HOME;
    process.env.CLAWQL_HOME = home;
    const store = createIssuedApiKeyStore({ path: storePath });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-a",
        role: "operator",
        scope: ["execute"],
        orgId: "org-a",
      })
    );
    const prev = {
      home: process.env.CLAWQL_HOME,
      store: process.env.CLAWQL_AUTH_API_KEY_STORE_PATH,
      mt: process.env.CLAWQL_MANAGED_MULTI_TENANT,
      org: process.env.CLAWQL_MANAGED_ORG_ID,
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = storePath;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_ORG_ID = "org-b";
    try {
      const keyOrg = await issuedKeyOrgFromHeaders({
        authorization: `Bearer ${issued.secret}`,
        "x-clawql-org": "org-b",
      });
      expect(keyOrg?.orgId).toBe("org-a");
      expect(
        orgIdForHostedV1({
          keyOrgId: keyOrg?.orgId,
          contextOrgId: "org-b",
          env: process.env,
        })
      ).toBe("org-a");
      expect(
        orgIdForHostedV1({
          keyOrgId: null,
          contextOrgId: "org-b",
          env: process.env,
        })
      ).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prevHome;
      if (prev.store === undefined) delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
      else process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = prev.store;
      if (prev.mt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = prev.mt;
      if (prev.org === undefined) delete process.env.CLAWQL_MANAGED_ORG_ID;
      else process.env.CLAWQL_MANAGED_ORG_ID = prev.org;
    }
  });
});

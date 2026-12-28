/**
 * Who can see a document, through every console route that could show it: the VIS rows
 * of the launch test plan, with real uploads.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { resetOrgCreditsForTests } from "clawql-payments";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processNextDocumentJobEffect } from "@/lib/managed/live/document-jobs";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
} from "@/test-utils/d6b-wire-harness";
import { startSupabaseAuthFake, type SupabaseAuthFake } from "@/test-utils/supabase-auth-fake";
import { Effect } from "effect";

const ORIGIN = "https://cloud.ontologiql.com";
const ORG = "org_private_docs";
/** In the file name and the text, so finding either anywhere is a leak. */
const SECRET = "zephyrine";

type Person = { readonly id: string; readonly token: string };

describe("who can see a document", { timeout: 30_000 }, () => {
  const savedEnv = { ...process.env };
  let auth: SupabaseAuthFake;
  let home: string;
  let ana: Person;
  let max: Person;
  let admin: Person;

  beforeEach(async () => {
    resetManagedRateLimitBucketsForTests();
    auth = await startSupabaseAuthFake();
    home = await makeClawqlHome("clawql-private-docs-");
    Object.assign(process.env, {
      NODE_ENV: "development",
      CLAWQL_HOME: home,
      CLAWQL_OBSIDIAN_VAULT_PATH: home,
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CONSOLE_ORIGIN: ORIGIN,
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: "cloud.ontologiql.com",
      CLAWQL_MEMORY_DB: "0",
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_REMOTE: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      NEXT_PUBLIC_SUPABASE_URL: auth.baseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: auth.anonKey,
    });
    for (const k of ["CLAWQL_E2E_HARNESS", "CLAWQL_MANAGED_AUTH_MOCK", "CLAWQL_MANAGED_ORG_ID"]) {
      delete process.env[k];
    }
    await resetOrgCreditsForTests(process.env);
    await provisionInternalWireOrg(ORG);
    ana = await person("ana", "member");
    max = await person("max", "member");
    admin = await person("adam", "billing_admin");
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    await auth.close();
  });

  async function person(name: string, orgRole: "member" | "billing_admin"): Promise<Person> {
    const user = auth.addUser({
      id: `user-${name}`,
      email: `${name}@company.test`,
      app_metadata: { org_id: ORG, org_name: "Company" },
      user_metadata: { full_name: name },
    });
    await ensureInternalWireMember({ orgId: ORG, userId: user.id, email: user.email, orgRole });
    return { id: user.id, token: auth.signIn(user.id).accessToken };
  }

  function request(who: Person, path: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${who.token}`);
    headers.set("host", "cloud.ontologiql.com");
    headers.set("origin", ORIGIN);
    if (typeof init.body === "string") headers.set("content-type", "application/json");
    return new Request(`${ORIGIN}${path}`, { ...init, headers });
  }

  async function pdf(): Promise<Uint8Array<ArrayBuffer>> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc
      .addPage([500, 300])
      .drawText(`The ${SECRET} agreement body has more than thirty-two readable characters.`, {
        x: 20,
        y: 150,
        size: 11,
        font,
      });
    return new Uint8Array(await doc.save());
  }

  /** Upload on the Documents page and let the background reader finish. */
  async function upload(who: Person, visibility?: "private" | "org"): Promise<Item> {
    const { POST } = await import("./route");
    const form = new FormData();
    form.append(
      "files",
      new File([await pdf()], `${SECRET}-agreement.pdf`, { type: "application/pdf" })
    );
    if (visibility) form.set("visibility", visibility);
    const res = await POST(request(who, "/api/managed/documents", { method: "POST", body: form }));
    expect(res.status, await res.clone().text()).toBe(202);
    return vi.waitFor(
      async () => {
        await Effect.runPromise(processNextDocumentJobEffect({ orgId: ORG }));
        const item = (await documents(who)).documents.find((d) => d.name.includes(SECRET));
        expect(item?.status).toBe("ready");
        return item!;
      },
      { timeout: 10_000 }
    );
  }

  type Item = { id: string; jobId?: string; notePath: string; name: string; status: string };
  type Listing = {
    documents: Item[];
    total: number;
    activeJobsCount: number;
    failedJobsCount: number;
  };

  async function documents(who: Person, query = ""): Promise<Listing> {
    const { GET } = await import("./route");
    const res = await GET(request(who, `/api/managed/documents${query}`));
    expect(res.status).toBe(200);
    return (await res.json()) as Listing;
  }

  async function setVisibility(who: Person, path: string, visibility: "private" | "org") {
    const { POST } = await import("../memory/route");
    return POST(
      request(who, "/api/managed/memory", {
        method: "POST",
        body: JSON.stringify({ action: "set_visibility", path, visibility }),
      })
    );
  }

  /** Everything the console would send this person that could contain the document. */
  async function everywhere(who: Person, item: Item): Promise<Record<string, string>> {
    const docs = await import("./route");
    const jobs = await import("./jobs/route");
    const original = await import("./original/route");
    const memory = await import("../memory/route");
    const audit = await import("../audit/route");
    const onboarding = await import("../onboarding/route");
    const note = encodeURIComponent(item.notePath);
    const calls: [string, (req: Request) => Promise<Response>][] = [
      ["/api/managed/documents", docs.GET],
      [`/api/managed/documents?q=${SECRET}`, docs.GET],
      ["/api/managed/documents/jobs", jobs.GET],
      [`/api/managed/documents/original?notePath=${note}`, original.GET],
      [`/api/managed/documents/original?uploadId=${item.id}`, original.GET],
      ["/api/managed/memory", memory.GET],
      [`/api/managed/memory?q=${SECRET}`, memory.GET],
      [`/api/managed/memory?id=${note}`, memory.GET],
      ["/api/managed/memory?view=uploads", memory.GET],
      ["/api/managed/audit", audit.GET],
      ["/api/managed/onboarding", onboarding.GET],
    ];
    const seen: Record<string, string> = {};
    for (const [path, handler] of calls) {
      const res = await handler(request(who, path));
      const type = res.headers.get("content-type") ?? "";
      seen[path] = type.includes("json") ? await res.text() : `${type} ${SECRET}`;
    }
    return seen;
  }

  const placesShowing = (seen: Record<string, string>) =>
    Object.entries(seen)
      .filter(([, body]) => body.toLowerCase().includes(SECRET))
      .map(([path]) => path);

  it("VIS-01: a private document is not found anywhere, and no count gives it away", async () => {
    const before = await documents(max);
    const item = await upload(ana, "private");
    expect(placesShowing(await everywhere(ana, item)).length).toBeGreaterThan(5);

    expect(placesShowing(await everywhere(max, item))).toEqual([]);
    const after = await documents(max);
    const counts = ({ total, activeJobsCount, failedJobsCount }: Listing) => ({
      total,
      activeJobsCount,
      failedJobsCount,
    });
    expect(counts(after)).toEqual(counts(before));
  });

  it("VIS-01: a private document stays unseen after its owner deletes it", async () => {
    const item = await upload(ana, "private");
    const { DELETE } = await import("./route");
    const gone = await DELETE(
      request(ana, "/api/managed/documents", {
        method: "DELETE",
        body: JSON.stringify({ id: item.id }),
      })
    );
    expect(gone.status, await gone.clone().text()).toBe(200);
    expect(placesShowing(await everywhere(max, item))).toEqual([]);
  });

  it("VIS-02: an upload with nothing chosen is found by a colleague", async () => {
    const item = await upload(ana);
    const seen = placesShowing(await everywhere(max, item));
    expect(seen).toContain("/api/managed/documents");
    expect(seen).toContain(`/api/managed/memory?q=${SECRET}`);
    expect(seen).toContain(
      `/api/managed/documents/original?notePath=${encodeURIComponent(item.notePath)}`
    );
  });

  it("VIS-04: changing a document to Only me hides it from a colleague on the next request", async () => {
    const item = await upload(ana);
    expect(placesShowing(await everywhere(max, item)).length).toBeGreaterThan(3);
    expect((await setVisibility(max, item.notePath, "private")).status).not.toBe(200);

    const changed = await setVisibility(ana, item.notePath, "private");
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(placesShowing(await everywhere(max, item))).toEqual([]);
    expect((await documents(max)).total).toBe(0);
    expect((await documents(ana)).documents).toMatchObject([
      { notePath: item.notePath, visibility: "private" },
    ]);

    expect((await setVisibility(ana, item.notePath, "org")).status).toBe(200);
    expect((await documents(max)).documents).toMatchObject([{ notePath: item.notePath }]);
  });

  it("VIS-06: an admin sees the count, size and owner of private items, can delete one, and cannot read it", async () => {
    const item = await upload(ana, "private");
    const { GET, POST } = await import("../memory/route");
    const inventory = async (who: Person) =>
      GET(request(who, "/api/managed/memory?view=admin-private"));
    expect((await inventory(max)).status).toBe(403);

    const listed = await inventory(admin);
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(text.toLowerCase()).not.toContain(SECRET);
    const body = JSON.parse(text) as {
      count: number;
      items: { id: string; sizeBytes: number; ownerUserId: string }[];
    };
    expect(body.count).toBe(1);
    expect(body.items).toEqual([
      { id: expect.any(String), sizeBytes: expect.any(Number), ownerUserId: ana.id },
    ]);
    expect(body.items[0]!.sizeBytes).toBeGreaterThan(0);
    expect(placesShowing(await everywhere(admin, item))).toEqual([]);
    expect((await setVisibility(admin, item.notePath, "org")).status).not.toBe(200);

    const erase = (who: Person) =>
      POST(
        request(who, "/api/managed/memory", {
          method: "POST",
          body: JSON.stringify({ action: "erase_private", id: body.items[0]!.id }),
        })
      );
    expect((await erase(max)).status).toBe(403);
    expect((await documents(ana)).total).toBe(1);
    const erased = await erase(admin);
    expect(erased.status, await erased.clone().text()).toBe(200);
    expect(((await (await inventory(admin)).json()) as { count: number }).count).toBe(0);
    expect((await documents(ana)).total).toBe(0);
    expect(await filesLeft()).toEqual([]);
  });

  it("VIS-06: deleting one person's private copy leaves a colleague's copy of the same file alone", async () => {
    await upload(ana, "private");
    const copy = await upload(max, "private");
    const { GET, POST } = await import("../memory/route");
    const listed = (await (
      await GET(request(admin, "/api/managed/memory?view=admin-private"))
    ).json()) as { items: { id: string; ownerUserId: string }[] };
    const target = listed.items.find((i) => i.ownerUserId === ana.id)!;
    const erased = await POST(
      request(admin, "/api/managed/memory", {
        method: "POST",
        body: JSON.stringify({ action: "erase_private", id: target.id }),
      })
    );
    expect(erased.status).toBe(200);
    expect((await documents(ana)).total).toBe(0);
    const { GET: original } = await import("./original/route");
    const path = `/api/managed/documents/original?notePath=${encodeURIComponent(copy.notePath)}`;
    expect((await original(request(max, path))).status).toBe(200);
  });

  /** Stored originals and page pictures, by name. */
  async function filesLeft(): Promise<string[]> {
    const left = await readdir(join(home, "orgs", ORG, "Documents"), { recursive: true }).catch(
      () => [] as string[]
    );
    return left.map(String).filter((name) => /\.(pdf|png)$/.test(name));
  }
});

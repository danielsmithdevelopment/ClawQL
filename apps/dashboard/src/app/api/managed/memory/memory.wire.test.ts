/**
 * Memory page data through its routes: uploads, agent notes, refusals, the 500-note cap,
 * visibility changes and private erases. Sign-in and roles are the real ones.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { governNativeHandler } from "clawql-api";
import { runWithMcpRequestContext } from "clawql-core";
import { handleMemoryIngestToolInput, handleMemoryRecallToolInput } from "clawql-memory/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  filesHolding,
  readTree,
  startWireWorld,
  textPdf,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_memory";

type Row = {
  readonly id: string;
  readonly title: string;
  readonly badge: string;
  readonly labels: readonly string[];
  readonly updatedAt?: string;
};
type Listing = {
  readonly results: Row[];
  readonly capped: boolean;
  readonly capMessage: string | null;
};

describe("/api/managed/memory wire", () => {
  let world: WireWorld;
  let ana: WirePerson;
  let max: WirePerson;
  let bea: WirePerson;

  beforeEach(async () => {
    world = await startWireWorld({ orgIds: [ORG] });
    ana = await world.addPerson({
      orgId: ORG,
      userId: "user-ana",
      name: "Ana Admin",
      role: "Org admin",
      orgRole: "billing_admin",
    });
    max = await world.addPerson({ orgId: ORG, userId: "user-max", name: "Max", role: "Member" });
    bea = await world.addPerson({ orgId: ORG, userId: "user-bea", name: "Bea", role: "Member" });
  });

  afterEach(async () => {
    await world.close();
  });

  const orgHome = () => join(world.home, "orgs", ORG);

  async function list(person: WirePerson, query = ""): Promise<Listing> {
    const { GET } = await import("./route");
    const res = await GET(
      wireRequest(person, `/api/managed/memory?q=${encodeURIComponent(query)}`)
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Listing;
  }

  async function upload(
    person: WirePerson,
    file: File,
    visibility: "org" | "private" = "org"
  ): Promise<Response> {
    const { POST } = await import("./route");
    const form = new FormData();
    form.set("visibility", visibility);
    form.set("file", file);
    return POST(wireRequest(person, "/api/managed/memory", { method: "POST", body: form }));
  }

  async function savedNote(res: Response): Promise<string> {
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { notePath: string }).notePath;
  }

  async function act(person: WirePerson, body: Record<string, unknown>): Promise<Response> {
    const { POST } = await import("./route");
    return POST(wireJson(person, "/api/managed/memory", body));
  }

  async function documentNames(person: WirePerson): Promise<string[]> {
    const { GET } = await import("@/app/api/managed/documents/route");
    const res = await GET(wireRequest(person, "/api/managed/documents"));
    expect(res.status).toBe(200);
    return ((await res.json()) as { documents: { name: string }[] }).documents.map((d) => d.name);
  }

  it("MEM-01 and MEM-02: lists a PDF, a Markdown file, a text file and two agent notes, each with a title and date", async () => {
    const started = Date.now();
    const uploads = [
      await savedNote(
        await upload(
          ana,
          new File([Buffer.from(await textPdf(["Lease renewal terms"]))], "lease.pdf", {
            type: "application/pdf",
          })
        )
      ),
      await savedNote(
        await upload(
          ana,
          new File(["# Onboarding plan\n\nWeek one."], "onboarding.md", { type: "text/markdown" })
        )
      ),
      await savedNote(
        await upload(
          ana,
          new File(["Parking spaces are numbered."], "parking.txt", { type: "text/plain" })
        )
      ),
    ];
    const ingest = governNativeHandler("memory_ingest", handleMemoryIngestToolInput);
    const agentNotes: string[] = [];
    for (const title of ["Agent note alpha", "Agent note beta"]) {
      const res = await runWithMcpRequestContext({ orgId: ORG }, () =>
        ingest({ title, insights: `${title} body` })
      );
      const saved = JSON.parse(res.content[0]!.text) as { ok: boolean; path: string };
      expect(saved.ok).toBe(true);
      agentNotes.push(saved.path);
    }

    const { results } = await list(max);
    const byId = new Map(results.map((row) => [row.id, row]));
    for (const id of [...uploads, ...agentNotes]) {
      const row = byId.get(id);
      expect(row, id).toBeDefined();
      expect(row!.title.trim()).not.toBe("");
      const changed = Date.parse(row!.updatedAt!);
      expect(changed).toBeGreaterThanOrEqual(started - 2_000);
      expect(changed).toBeLessThanOrEqual(Date.now() + 2_000);
    }
    const titles = [...uploads, ...agentNotes].map((id) => byId.get(id)!.title);
    expect(titles).toEqual([
      "lease",
      "onboarding",
      "parking",
      "Agent note alpha",
      "Agent note beta",
    ]);
  }, 40_000);

  it("MEM-03: refuses an oversized or unsupported file with a clear message and stores nothing", async () => {
    await savedNote(await upload(ana, new File(["kept"], "kept.txt", { type: "text/plain" })));
    const snapshot = async () =>
      (await readTree(orgHome())).map((f) => `${f.path}:${f.bytes.toString("base64")}`).sort();
    const before = await snapshot();

    const tooBig = new File(
      [new Uint8Array(50 * 1024 * 1024 + 1).fill(120)],
      "oversized-refused.txt",
      {
        type: "text/plain",
      }
    );
    const wrongType = new File(["MZ refused-type-word"], "refused.exe", {
      type: "application/octet-stream",
    });

    const big = await upload(ana, tooBig);
    expect(big.status).toBe(413);
    expect(((await big.json()) as { message: string }).message).toBe(
      "This file is over the 50 MB limit. It was not saved."
    );
    const bad = await upload(ana, wrongType);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { message: string }).message).toBe(
      "This file type is not supported. Use PDF, Word, Excel, PowerPoint, PNG, JPEG, TIFF, Markdown, or text. It was not saved."
    );

    const documents = await import("@/app/api/managed/documents/route");
    const form = new FormData();
    form.append("files", tooBig);
    form.append("files", wrongType);
    const batch = await documents.POST(
      wireRequest(ana, "/api/managed/documents", { method: "POST", body: form })
    );
    expect(batch.status).toBe(400);
    const { jobs, rejected } = (await batch.json()) as {
      jobs: unknown[];
      rejected: { filename: string; error: string }[];
    };
    expect(jobs).toEqual([]);
    expect(rejected.map((r) => r.filename)).toEqual(["oversized-refused.txt", "refused.exe"]);
    expect(rejected[0]!.error).toContain("over the 50 MB limit");
    expect(rejected[1]!.error).toContain("not supported");

    expect(await snapshot()).toEqual(before);
    expect(await documentNames(ana)).toEqual(["kept.txt"]);
  }, 40_000);

  it("MEM-16: says it shows the first 500 notes, and search finds a note after them", async () => {
    const dir = join(orgHome(), "Memory", "bulk");
    await mkdir(dir, { recursive: true });
    await Promise.all(
      Array.from({ length: 520 }, (_, i) =>
        writeFile(
          join(dir, `n-${String(i).padStart(4, "0")}.md`),
          `# Bulk ${i}\n\n${i === 519 ? "lastnoteonlyword" : "common"}\n`,
          "utf8"
        )
      )
    );

    const all = await list(ana);
    expect(all.results).toHaveLength(500);
    expect(all.capMessage).toBe("Showing first 500 notes");
    expect(all.results.map((r) => r.id)).not.toContain("Memory/bulk/n-0519.md");

    const found = await list(ana, "lastnoteonlyword");
    expect(found.results.map((r) => r.id)).toEqual(["Memory/bulk/n-0519.md"]);
    expect(found.capMessage).toBeNull();
  }, 40_000);

  it("MEM-12: a member opens a restricted-label note and sees its label and badge", async () => {
    const dir = join(orgHome(), "Memory");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "board-pack.md"),
      `---\ntitle: "Board pack"\nifc_labels: ["restricted", "source:untrusted"]\n---\n# Board pack\n\nQuarterly numbers.\n`,
      "utf8"
    );

    const { GET } = await import("./route");
    const res = await GET(
      wireRequest(max, `/api/managed/memory?id=${encodeURIComponent("Memory/board-pack.md")}`)
    );
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as { result: Row & { summary: string } };
    expect(result.labels).toEqual(expect.arrayContaining(["restricted", "source:untrusted"]));
    expect(result.badge).toBe("Tainted");
    expect(result.summary).toContain("Quarterly numbers.");
  }, 40_000);

  it("MEM-11: a note imported from outside shows its label and the Tainted badge", async () => {
    const dir = join(orgHome(), "Memory", "drive");
    await mkdir(dir, { recursive: true });
    // What `ingest_external_knowledge` saves; gateway-memory-journey.test.ts checks that it does.
    await writeFile(
      join(dir, "supplier-terms.md"),
      `---\ntitle: "Supplier terms"\nifc_labels: ["source:untrusted-external"]\ntags: ["clawql-tainted"]\n---\n# Supplier terms\n\nNet 30 days.\n`,
      "utf8"
    );
    const [row] = (await list(max, "supplier")).results;
    expect(row).toMatchObject({ title: "Supplier terms", badge: "Tainted" });
    expect(row!.labels).toContain("source:untrusted-external");
  }, 40_000);

  it("DOC-10: a deleted document is gone from every file and MCP recall finds nothing", async () => {
    const word = "deletedocumentword";
    const notePath = await savedNote(
      await upload(
        ana,
        new File([`Contract with ${word}`], "contract-delete.txt", { type: "text/plain" })
      )
    );
    const recall = async () =>
      (
        await runWithMcpRequestContext({ orgId: ORG, aiProvider: "local" }, () =>
          handleMemoryRecallToolInput({ query: word, minScore: 0.05, limit: 20 })
        )
      ).content[0]!.text;
    expect(await recall()).toContain(notePath);
    expect(await filesHolding(orgHome(), word)).not.toEqual([]);

    const { DELETE } = await import("@/app/api/managed/documents/route");
    const res = await DELETE(wireJson(ana, "/api/managed/documents", { notePath }, "DELETE"));
    expect(res.status, await res.clone().text()).toBe(200);

    const after = JSON.parse(await recall()) as { results?: { path?: string }[] };
    expect((after.results ?? []).map((r) => r.path)).not.toContain(notePath);
    expect(await filesHolding(orgHome(), word)).toEqual([]);
    expect(await filesHolding(orgHome(), "contract-delete.txt")).toEqual([]);
    expect((await list(ana, word)).results).toEqual([]);
  }, 40_000);

  it("stops listing a document to colleagues once its owner makes it private", async () => {
    const notePath = await savedNote(
      await upload(max, new File(["plan"], "layoff-plan.txt", { type: "text/plain" }))
    );
    expect(await documentNames(bea)).toEqual(["layoff-plan.txt"]);

    const change = (visibility: string) =>
      act(max, { action: "set_visibility", path: notePath, visibility });
    expect((await change("private")).status).toBe(200);
    expect(await documentNames(bea)).toEqual([]);
    expect(await documentNames(ana)).toEqual([]);
    expect(await documentNames(max)).toEqual(["layoff-plan.txt"]);

    expect((await change("org")).status).toBe(200);
    expect(await documentNames(bea)).toEqual(["layoff-plan.txt"]);
  }, 40_000);

  it("leaves no name or text behind when an admin deletes a private item", async () => {
    await savedNote(
      await upload(
        max,
        new File(["privatebodyword"], "max-secret-title.txt", { type: "text/plain" }),
        "private"
      )
    );
    const { GET } = await import("./route");
    const listed = (await (
      await GET(wireRequest(ana, "/api/managed/memory?view=admin-private"))
    ).json()) as { items: { id: string }[] };
    expect(listed.items).toHaveLength(1);

    const res = await act(ana, { action: "erase_private", id: listed.items[0]!.id });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await filesHolding(orgHome(), "privatebodyword")).toEqual([]);
    expect(await filesHolding(orgHome(), "max-secret-title.txt")).toEqual([]);

    const uploads = await (await GET(wireRequest(bea, "/api/managed/memory?view=uploads"))).text();
    expect(uploads).not.toContain("max-secret-title");
  }, 40_000);
});

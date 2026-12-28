/**
 * DEL-16: removing a person who has private notes and private documents.
 * Every step goes through the console routes with real sign-in and roles.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { getOrg } from "clawql-payments";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  filesHolding,
  startWireWorld,
  textPdf,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_remove_private";
const PDF_WORD = "maxprivatepdfword";
const NOTE_WORD = "maxprivatenoteword";
const PDF_NAME = "max-salary.pdf";
const NOTE_NAME = "max-diary.txt";

describe("removing a member who has private notes and documents (DEL-16)", () => {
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

  type Listed = { id: string; name: string; notePath: string | null; status: string };

  async function documentsFor(person: WirePerson): Promise<Listed[]> {
    const { GET } = await import("@/app/api/managed/documents/route");
    const res = await GET(wireRequest(person, "/api/managed/documents"));
    expect(res.status).toBe(200);
    return ((await res.json()) as { documents: Listed[] }).documents;
  }

  async function searchFor(person: WirePerson, word: string): Promise<string[]> {
    const { GET } = await import("@/app/api/managed/memory/route");
    const res = await GET(wireRequest(person, `/api/managed/memory?q=${word}`));
    expect(res.status).toBe(200);
    return ((await res.json()) as { results: { id: string }[] }).results.map((r) => r.id);
  }

  async function originalStatus(person: WirePerson, notePath: string): Promise<number> {
    const { GET } = await import("@/app/api/managed/documents/original/route");
    const res = await GET(
      wireRequest(
        person,
        `/api/managed/documents/original?notePath=${encodeURIComponent(notePath)}`
      )
    );
    return res.status;
  }

  async function removeMax(body: Record<string, unknown>): Promise<Response> {
    const { POST } = await import("./route");
    return POST(
      wireJson(ana, "/api/managed/team", {
        action: "remove",
        memberTenantId: max.userId,
        ...body,
      })
    );
  }

  async function activeMembers(): Promise<string[]> {
    const org = await getOrg(ORG, process.env);
    return (org?.members ?? []).filter((m) => m.status === "active").map((m) => m.memberTenantId);
  }

  /** Max uploads one private PDF and one private text note. Returns their note paths. */
  async function maxUploadsPrivateItems(): Promise<{ pdfNote: string; textNote: string }> {
    const documents = await import("@/app/api/managed/documents/route");
    const form = new FormData();
    form.set("visibility", "private");
    form.append(
      "files",
      new File([Buffer.from(await textPdf([`Salary letter ${PDF_WORD} for the year`]))], PDF_NAME, {
        type: "application/pdf",
      })
    );
    const upload = await documents.POST(
      wireRequest(max, "/api/managed/documents", { method: "POST", body: form })
    );
    expect(upload.status).toBe(202);

    const memory = await import("@/app/api/managed/memory/route");
    const noteForm = new FormData();
    noteForm.set("visibility", "private");
    noteForm.set("file", new File([`Diary entry ${NOTE_WORD}`], NOTE_NAME, { type: "text/plain" }));
    const note = await memory.POST(
      wireRequest(max, "/api/managed/memory", { method: "POST", body: noteForm })
    );
    expect(note.status).toBe(200);
    const textNote = ((await note.json()) as { notePath: string }).notePath;

    let pdf: Listed | undefined;
    await expect
      .poll(
        async () => {
          pdf = (await documentsFor(max)).find((d) => d.name === PDF_NAME);
          return pdf?.status;
        },
        { timeout: 20_000 }
      )
      .toBe("ready");
    const sha = (await readdir(join(world.home, "orgs", ORG, "Documents")))
      .find((name) => name.endsWith(".pdf"))!
      .replace(".pdf", "");
    const pages = join(world.home, "orgs", ORG, "Documents", "pages", sha);
    await mkdir(pages, { recursive: true });
    await writeFile(join(pages, "page-1.png"), `scan picture ${PDF_WORD}`, "utf8");
    return { pdfNote: pdf!.notePath!, textNote };
  }

  it("asks for a choice first, and changes nothing until one is made", async () => {
    const { pdfNote } = await maxUploadsPrivateItems();

    const res = await removeMax({});
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("private_items_choice_required");

    expect(await activeMembers()).toContain(max.userId);
    expect(await originalStatus(max, pdfNote)).toBe(200);
    for (const person of [ana, bea]) {
      expect(await documentsFor(person)).toEqual([]);
      expect(await searchFor(person, PDF_WORD)).toEqual([]);
    }
  }, 40_000);

  it("deletes the private note, document, original, page pictures and records", async () => {
    const { pdfNote } = await maxUploadsPrivateItems();
    const orgHome = join(world.home, "orgs", ORG);
    expect(await filesHolding(orgHome, NOTE_WORD)).not.toEqual([]);
    expect(await filesHolding(orgHome, PDF_NAME)).not.toEqual([]);

    const res = await removeMax({ privateItems: "delete" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await activeMembers()).not.toContain(max.userId);

    for (const word of [PDF_WORD, NOTE_WORD]) {
      expect(await filesHolding(orgHome, word)).toEqual([]);
    }
    for (const name of [PDF_NAME, NOTE_NAME]) {
      expect(await filesHolding(orgHome, name)).toEqual([]);
    }
    const left = await readdir(join(orgHome, "Documents"), { recursive: true });
    expect(left.filter((name) => /\.(pdf|png)$/.test(name))).toEqual([]);

    for (const person of [ana, bea]) {
      expect(await documentsFor(person)).toEqual([]);
      expect(await searchFor(person, NOTE_WORD)).toEqual([]);
      expect(await originalStatus(person, pdfNote)).toBe(404);
    }
  }, 40_000);

  it("gives them to the named person only, and they stay private", async () => {
    const { pdfNote, textNote } = await maxUploadsPrivateItems();

    const refused = await removeMax({
      privateItems: "transfer",
      transferToUserId: "user-stranger",
    });
    expect(refused.status).toBe(400);
    expect(await activeMembers()).toContain(max.userId);

    const res = await removeMax({ privateItems: "transfer", transferToUserId: bea.userId });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await activeMembers()).not.toContain(max.userId);

    const beaDocuments = await documentsFor(bea);
    expect(beaDocuments.map((d) => d.name).sort()).toEqual([NOTE_NAME, PDF_NAME]);
    expect(beaDocuments).toEqual(
      beaDocuments.map((d) => expect.objectContaining({ ...d, visibility: "private" }))
    );
    expect(await searchFor(bea, PDF_WORD)).toEqual([pdfNote]);
    expect(await searchFor(bea, NOTE_WORD)).toEqual([textNote]);
    expect(await originalStatus(bea, pdfNote)).toBe(200);

    expect(await documentsFor(ana)).toEqual([]);
    expect(await searchFor(ana, PDF_WORD)).toEqual([]);
    expect(await searchFor(ana, NOTE_WORD)).toEqual([]);
    expect(await originalStatus(ana, pdfNote)).toBe(404);
  }, 40_000);

  it("deletes a private file that has not been read yet", async () => {
    const { enqueueDocumentConversionJobEffect } = await import("@/lib/managed/live/document-jobs");
    const { Effect } = await import("effect");
    await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: {
          mode: "supabase",
          userId: max.userId,
          email: max.email,
          displayName: max.name,
          role: "Member",
          initials: "M",
          orgId: ORG,
          orgName: ORG,
          planLabel: "Team plan",
        },
        filename: "max-waiting.txt",
        bytes: new TextEncoder().encode("max waiting file maxwaitingword"),
        contentType: "text/plain",
        visibility: "private",
        env: process.env,
      })
    );
    const orgHome = join(world.home, "orgs", ORG);
    expect(await filesHolding(orgHome, "maxwaitingword")).not.toEqual([]);

    const asked = await removeMax({});
    expect(asked.status).toBe(400);
    expect(await asked.text()).toContain("private_items_choice_required");

    const res = await removeMax({ privateItems: "delete" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await filesHolding(orgHome, "maxwaitingword")).toEqual([]);
    expect(await filesHolding(orgHome, "max-waiting.txt")).toEqual([]);
  }, 40_000);
});

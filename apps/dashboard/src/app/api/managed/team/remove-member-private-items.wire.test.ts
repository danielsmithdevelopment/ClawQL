/**
 * DEL-16: removing a person who has private notes and private documents.
 * Every step goes through the console routes with real sign-in and roles.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  readDocumentJob,
  readState,
  readStateText,
  seedState,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { IdentityStoreService, identityStoreLiveLayer } from "clawql-auth";
import { listPostgresDocumentJobs } from "clawql-core";
import { getOrg } from "clawql-payments";
import { Effect } from "effect";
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
    expect(res.status).toBe(409);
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
    expect(asked.status).toBe(409);
    expect(await asked.text()).toContain("private_items_choice_required");

    const res = await removeMax({ privateItems: "delete" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await filesHolding(orgHome, "maxwaitingword")).toEqual([]);
    expect(await filesHolding(orgHome, "max-waiting.txt")).toEqual([]);
  }, 40_000);

  const NOTE_ALIAS_WORD = "maxtwoidnoteword";
  const UPLOAD_ALIAS_WORD = "maxtwoiduploadword";
  const NOTE_ALIAS_NAME = "max-alias-note.md";
  const UPLOAD_ALIAS_NAME = "max-alias-waiting.txt";

  async function storeMaxUnderTwoIds(): Promise<{
    readonly firstId: string;
    readonly secondId: string;
  }> {
    return Effect.runPromise(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const created = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: max.userId,
          email: max.email,
        });
        yield* ids.recordOrgId({ userId: created.userId, orgId: ORG });
        const recipient = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: bea.userId,
          email: bea.email,
        });
        yield* ids.recordOrgId({ userId: recipient.userId, orgId: ORG });
        return { firstId: max.userId, secondId: created.userId };
      }).pipe(Effect.provide(identityStoreLiveLayer(process.env)))
    );
  }

  async function plantTwoIdPrivateItems(ids: {
    readonly firstId: string;
    readonly secondId: string;
  }): Promise<void> {
    const orgHome = join(world.home, "orgs", ORG);
    await mkdir(join(orgHome, "Memory"), { recursive: true });
    await writeFile(
      join(orgHome, "Memory", NOTE_ALIAS_NAME),
      `---\ntitle: "Alias note"\nownerUserId: ${JSON.stringify(ids.firstId)}\nvisibility: "private"\n---\n# Alias note\n\n${NOTE_ALIAS_WORD}\n`,
      "utf8"
    );

    const { enqueueDocumentConversionJobEffect } = await import("@/lib/managed/live/document-jobs");
    await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: {
          mode: "supabase",
          userId: ids.secondId,
          email: max.email,
          displayName: max.name,
          role: "Member",
          initials: "M",
          orgId: ORG,
          orgName: ORG,
          planLabel: "Team plan",
        },
        filename: UPLOAD_ALIAS_NAME,
        bytes: new TextEncoder().encode(`waiting upload ${UPLOAD_ALIAS_WORD}`),
        contentType: "text/plain",
        visibility: "private",
        env: process.env,
      })
    );

    const uploadsPath = join(orgHome, "Auth", "memory-uploads.json");
    await mkdir(join(orgHome, "Auth"), { recursive: true });
    let store: { version: number; uploads: unknown[]; updatedAt?: string } = {
      version: 1,
      uploads: [],
    };
    try {
      store = JSON.parse(await readStateText(uploadsPath)) as typeof store;
    } catch {
      // The org may not have an uploads file until the first finished note.
    }
    store.uploads.push({
      id: "upl_alias_waiting",
      file: UPLOAD_ALIAS_NAME,
      meta: "waiting",
      addedBy: max.name,
      uploaderUserId: ids.secondId,
      pipeline: "memory",
      added: new Date().toISOString(),
      status: "waiting",
      tone: "neutral",
      source: "people",
      notePath: "Memory/uploads/max-alias-waiting.md",
      labels: [],
      sizeBytes: 32,
      contentType: "text/plain",
      visibility: "private",
    });
    await seedState(uploadsPath, { ...store, version: 1 });
  }

  async function privateStoresHolding(text: string): Promise<string[]> {
    const orgHome = join(world.home, "orgs", ORG);
    const hits: string[] = [];
    for (const rel of ["Memory", "Documents", "Auth/document-jobs"]) {
      hits.push(...(await filesHolding(join(orgHome, rel), text)));
    }
    const uploadsPath = join(orgHome, "Auth", "memory-uploads.json");
    const uploads = await readStateText(uploadsPath).catch(() => "");
    if (uploads.includes(text)) hits.push(uploadsPath);
    return hits;
  }

  it("deletes a two-id member's private note and unfinished upload, leaving nothing behind", async () => {
    const ids = await storeMaxUnderTwoIds();
    await plantTwoIdPrivateItems(ids);
    const orgHome = join(world.home, "orgs", ORG);
    expect(await filesHolding(orgHome, NOTE_ALIAS_WORD)).not.toEqual([]);
    expect(await filesHolding(orgHome, UPLOAD_ALIAS_WORD)).not.toEqual([]);

    const asked = await removeMax({});
    expect(asked.status).toBe(409);
    expect(await asked.text()).toContain("private_items_choice_required");

    const res = await removeMax({ privateItems: "delete" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await activeMembers()).not.toContain(max.userId);
    for (const text of [
      NOTE_ALIAS_WORD,
      UPLOAD_ALIAS_WORD,
      NOTE_ALIAS_NAME,
      UPLOAD_ALIAS_NAME,
      `"uploaderUserId": "${ids.secondId}"`,
      `"ownerUserId": "${ids.firstId}"`,
    ]) {
      expect(await privateStoresHolding(text), text).toEqual([]);
    }
  }, 40_000);

  it("transfers a two-id member's private note and unfinished upload to the recipient's resolved id", async () => {
    const ids = await storeMaxUnderTwoIds();
    await plantTwoIdPrivateItems(ids);

    const res = await removeMax({
      privateItems: "transfer",
      transferToUserId: `member_${bea.userId}`,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await activeMembers()).not.toContain(max.userId);

    const orgHome = join(world.home, "orgs", ORG);
    const note = await readFile(join(orgHome, "Memory", NOTE_ALIAS_NAME), "utf8");
    expect(note).toContain(`ownerUserId: ${JSON.stringify(bea.userId)}`);
    expect(note).not.toContain(ids.firstId);
    expect(note).not.toContain(ids.secondId);

    const jobsDir = join(orgHome, "Auth", "document-jobs");
    const jobs = process.env.CLAWQL_STATE_DATABASE_URL
      ? ((await listPostgresDocumentJobs({ orgId: ORG, env: process.env })) as {
          uploaderUserId?: string;
          filename?: string;
        }[])
      : await Promise.all(
          (await readdir(jobsDir))
            .filter((name) => name.endsWith(".json"))
            .map(
              async (name) =>
                (await readDocumentJob(join(jobsDir, name))) as {
                  uploaderUserId?: string;
                  filename?: string;
                }
            )
        );
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs) {
      if (job.filename === UPLOAD_ALIAS_NAME) {
        expect(job.uploaderUserId).toBe(bea.userId);
      }
      expect(job.uploaderUserId).not.toBe(ids.firstId);
      expect(job.uploaderUserId).not.toBe(ids.secondId);
    }

    const uploads = (await readState(join(orgHome, "Auth", "memory-uploads.json"))) as {
      uploads: { file: string; uploaderUserId: string; visibility?: string }[];
    };
    const waiting = uploads.uploads.find((row) => row.file === UPLOAD_ALIAS_NAME);
    expect(waiting?.uploaderUserId).toBe(bea.userId);
    expect(waiting?.visibility).toBe("private");

    expect(await searchFor(ana, NOTE_ALIAS_WORD)).toEqual([]);
    expect(await searchFor(bea, NOTE_ALIAS_WORD)).toEqual([`Memory/${NOTE_ALIAS_NAME}`]);
    expect(await privateStoresHolding(`"uploaderUserId": "${ids.secondId}"`)).toEqual([]);
    expect(await privateStoresHolding(`"ownerUserId": "${ids.firstId}"`)).toEqual([]);
    expect(await privateStoresHolding(`"uploaderUserId": "${ids.firstId}"`)).toEqual([]);
  }, 40_000);
});

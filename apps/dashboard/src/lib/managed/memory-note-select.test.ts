import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  getManagedMemoryEffect,
  listManagedMemoryEffect,
  MEMORY_VIEWER_MAX_NOTES,
  type ManagedMemoryResult,
} from "@/lib/managed/live/memory";
import {
  MEMORY_NOTE_UNAVAILABLE_MESSAGE,
  resolveSelectedMemoryNote,
} from "@/lib/managed/memory-note-select";

const dashboardSrc = join(dirname(fileURLToPath(import.meta.url)), "../..");
const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Memory exact-path source link selection (T15 step 5)", () => {
  const firstNote: ManagedMemoryResult = {
    id: "Memory/a-first.md",
    kind: "NOTE",
    title: "First note",
    summary: "First summary",
    badge: "Note",
    badgeTone: "neutral",
    labels: [],
  };
  const beyondCapNote: ManagedMemoryResult = {
    id: "Memory/zzz-beyond-cap.md",
    kind: "NOTE",
    title: "Beyond cap note",
    summary: "Exact target summary",
    badge: "Note",
    badgeTone: "neutral",
    labels: [],
  };

  it("loads a note outside the initial list via directNote and never falls back to the first note", () => {
    // While loading the requested note, never flash results[0].
    expect(
      resolveSelectedMemoryNote({
        results: [firstNote],
        selectedId: beyondCapNote.id,
        directNote: null,
        requestedNoteId: beyondCapNote.id,
        noteUnavailable: false,
      })
    ).toBeNull();

    // Once directNote arrives, display the exact requested note.
    expect(
      resolveSelectedMemoryNote({
        results: [firstNote],
        selectedId: beyondCapNote.id,
        directNote: beyondCapNote,
        requestedNoteId: beyondCapNote.id,
        noteUnavailable: false,
      })
    ).toEqual(beyondCapNote);

    // When the note is also in results, prefer directNote so detail metadata (originalAvailable/originalExt) is kept.
    const enrichedFirstNote: ManagedMemoryResult = {
      ...firstNote,
      originalAvailable: true,
      originalExt: ".pdf",
      originalFilename: "first.pdf",
    };
    expect(
      resolveSelectedMemoryNote({
        results: [firstNote],
        selectedId: firstNote.id,
        directNote: enrichedFirstNote,
        requestedNoteId: firstNote.id,
        noteUnavailable: false,
      })
    ).toEqual(enrichedFirstNote);
  });

  it("returns null (shows unavailable message) instead of falling back to the first note when missing or unreadable", () => {
    expect(MEMORY_NOTE_UNAVAILABLE_MESSAGE).toBe("This note is not available.");
    expect(
      resolveSelectedMemoryNote({
        results: [firstNote],
        selectedId: null,
        directNote: null,
        requestedNoteId: "Memory/missing-or-private.md",
        noteUnavailable: true,
      })
    ).toBeNull();

    // Without a requested ?note=, defaults to the first note in the list.
    expect(
      resolveSelectedMemoryNote({
        results: [firstNote],
        selectedId: null,
        directNote: null,
        requestedNoteId: null,
        noteUnavailable: false,
      })
    ).toEqual(firstNote);
  });

  it("loads an exact note beyond MEMORY_VIEWER_MAX_NOTES via getManagedMemoryEffect and refuses unreadable or missing notes", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-exact-"));
    cleanupDirs.push(home);
    const orgId = "org_mem_exact";
    const memDir = join(home, "orgs", orgId, "Memory");
    await mkdir(memDir, { recursive: true });

    // Create MEMORY_VIEWER_MAX_NOTES + 2 notes so zzz-beyond-cap.md falls outside the initial 500-note list.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < MEMORY_VIEWER_MAX_NOTES + 1; i++) {
      const name = `n-${String(i).padStart(4, "0")}.md`;
      writes.push(writeFile(join(memDir, name), `# Note ${i}\nBody ${i}\n`, "utf8"));
    }
    writes.push(
      writeFile(
        join(memDir, "zzz-beyond-cap.md"),
        "---\ntitle: Beyond Cap Target\n---\n# Beyond Cap Target\nExact target body EXACT_BEYOND_CAP_701.\n",
        "utf8"
      )
    );
    writes.push(
      writeFile(
        join(memDir, "zzz-private-bob.md"),
        '---\ntitle: Bob Private\nvisibility: "private"\nownerUserId: "user_bob"\n---\n# Bob Private\nPrivate secret.\n',
        "utf8"
      )
    );
    await Promise.all(writes);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };

    const listed = await Effect.runPromise(
      listManagedMemoryEffect({ orgId, env, requesterUserId: "user_alice" })
    );
    expect(listed.capped).toBe(true);
    expect(listed.results.some((r) => r.id === "Memory/zzz-beyond-cap.md")).toBe(false);

    // Direct exact-path lookup finds the note outside the initial 500-note list.
    const exact = await Effect.runPromise(
      getManagedMemoryEffect("Memory/zzz-beyond-cap.md", {
        orgId,
        env,
        requesterUserId: "user_alice",
      })
    );
    expect(exact.result?.id).toBe("Memory/zzz-beyond-cap.md");
    expect(exact.result?.summary).toContain("EXACT_BEYOND_CAP_701");

    // Missing note returns null (not results[0]).
    const missing = await Effect.runPromise(
      getManagedMemoryEffect("Memory/does-not-exist.md", {
        orgId,
        env,
        requesterUserId: "user_alice",
      })
    );
    expect(missing.result).toBeNull();

    // Colleague's private note returns null for Alice and succeeds for Bob.
    const privateAsAlice = await Effect.runPromise(
      getManagedMemoryEffect("Memory/zzz-private-bob.md", {
        orgId,
        env,
        requesterUserId: "user_alice",
      })
    );
    expect(privateAsAlice.result).toBeNull();

    const privateAsBob = await Effect.runPromise(
      getManagedMemoryEffect("Memory/zzz-private-bob.md", {
        orgId,
        env,
        requesterUserId: "user_bob",
      })
    );
    expect(privateAsBob.result?.id).toBe("Memory/zzz-private-bob.md");

    // Path traversal is refused.
    const traversal = await Effect.runPromise(
      getManagedMemoryEffect("../Dashboard/data-policy.json", {
        orgId,
        env,
        requesterUserId: "user_alice",
      })
    );
    expect(traversal.result).toBeNull();
  });

  it("wires MemoryPage to load exact ?note= and show the unavailable state without falling back", () => {
    const page = readFileSync(join(dashboardSrc, "components/managed/MemoryPage.tsx"), "utf8");
    expect(page).toContain("resolveSelectedMemoryNote");
    expect(page).toContain("MEMORY_NOTE_UNAVAILABLE_MESSAGE");
    expect(page).toContain("memory-note-unavailable");
    expect(page).toContain("fetchManagedMemory({ id: noteId })");
  });
});

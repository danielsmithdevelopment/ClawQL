import { describe, expect, it } from "vitest";

import { canReadNote, noteAccessFromMarkdown, parseNoteAccess } from "./can-read-note.js";

describe("canReadNote", () => {
  it("treats a missing visibility as org", () => {
    expect(parseNoteAccess({}).visibility).toBe("org");
    expect(canReadNote({ note: {}, requesterUserId: "user-b" })).toBe(true);
    expect(canReadNote({ note: {}, requesterUserId: null })).toBe(true);
  });

  it("lets only the owner read a private note", () => {
    const note = { ownerUserId: "user-a", visibility: "private" };
    expect(canReadNote({ note, requesterUserId: "user-a" })).toBe(true);
    expect(canReadNote({ note, requesterUserId: "user-b" })).toBe(false);
    expect(canReadNote({ note, requesterUserId: null })).toBe(false);
  });

  it("hides an unreadable setting from everyone", () => {
    const note = { ownerUserId: "user-a", visibility: "secret" };
    expect(parseNoteAccess(note).visibility).toBe("unreadable");
    expect(canReadNote({ note, requesterUserId: "user-a" })).toBe(false);
    expect(canReadNote({ note, requesterUserId: "admin" })).toBe(false);
  });

  it("hides a private note that has no owner", () => {
    expect(
      canReadNote({
        note: { visibility: "private" },
        requesterUserId: "user-a",
      })
    ).toBe(false);
  });

  it("reads access fields from markdown frontmatter", () => {
    const markdown = `---\ntitle: "Plan"\nownerUserId: "user-a"\nvisibility: "private"\n---\n\nbody\n`;
    expect(noteAccessFromMarkdown(markdown)).toEqual({
      ownerUserId: "user-a",
      visibility: "private",
    });
  });

  it("accepts Windows line endings on a private header", () => {
    const markdown = `---\r\ntitle: "Plan"\r\nownerUserId: "user-a"\r\nvisibility: "private"\r\n---\r\n\r\nbody\r\n`;
    expect(noteAccessFromMarkdown(markdown)).toEqual({
      ownerUserId: "user-a",
      visibility: "private",
    });
    expect(canReadNote({ note: noteAccessFromMarkdown(markdown), requesterUserId: "user-b" })).toBe(
      false
    );
    expect(canReadNote({ note: noteAccessFromMarkdown(markdown), requesterUserId: "user-a" })).toBe(
      true
    );
  });

  it("hides a header whose visibility line does not parse", () => {
    const markdown = `---\ntitle: "Plan"\nvisibility private\nownerUserId: "user-a"\n---\nSECRET SENTENCE HERE that is long enough\n`;
    expect(noteAccessFromMarkdown(markdown).visibility).toBe("unreadable");
    expect(canReadNote({ note: noteAccessFromMarkdown(markdown), requesterUserId: "user-b" })).toBe(
      false
    );
  });

  it("hides a note whose header starts but does not close", () => {
    const markdown = `---\ntitle: "Plan"\nownerUserId: "user-a"\nvisibility: "private"\n\nbody\n`;
    expect(noteAccessFromMarkdown(markdown).visibility).toBe("unreadable");
    expect(canReadNote({ note: noteAccessFromMarkdown(markdown), requesterUserId: "user-a" })).toBe(
      false
    );
    expect(canReadNote({ note: noteAccessFromMarkdown(markdown), requesterUserId: "user-b" })).toBe(
      false
    );
  });
});

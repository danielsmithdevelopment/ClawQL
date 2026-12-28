/**
 * Large company exports must be complete zips that ordinary tools read in full
 * (test plan DEL-03). These run the real export job and the real download
 * response, then compare every name and content hash with independent readers.
 *
 * The multi-gigabyte case needs about 40 GB of free disk plus `7z` and `bsdtar`:
 *   CLAWQL_EXPORT_LARGE_TEST=1 npx vitest run src/lib/managed/live/org-export.large.test.ts
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { streamExportDownloadResponse } from "@/app/org/export/export-route-helpers";
import { MOCK_MANAGED_SESSION, type ManagedSession } from "@/lib/managed/session";

import {
  openOrgExportDownloadEffect,
  startOrgExportJobEffect,
  type OrgExportDeps,
} from "./org-export";

const RUN_MULTI_GIB = process.env.CLAWQL_EXPORT_LARGE_TEST === "1";
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const PYTHON_READER = `
import hashlib, json, struct, sys, zipfile
out = {}
with zipfile.ZipFile(sys.argv[1]) as z, open(sys.argv[1], "rb") as raw:
    for info in z.infolist():
        assert info.filename not in out, "duplicate entry " + info.filename
        # 7-Zip rejects an entry whose two headers disagree on flags; Python alone would not notice.
        raw.seek(info.header_offset + 6)
        local_flags = struct.unpack("<H", raw.read(2))[0]
        assert local_flags == info.flag_bits, f"flags differ for {info.filename}: {local_flags} != {info.flag_bits}"
        h = hashlib.sha256()
        with z.open(info) as f:
            while chunk := f.read(1 << 20):
                h.update(chunk)
        out[info.filename] = h.hexdigest()
json.dump(out, sys.stdout)
`;

type Hashes = Map<string, string>;

const EXTRACTORS: Readonly<Record<string, (zip: string, dir: string) => readonly string[]>> = {
  unzip: (zip, dir) => ["-q", zip, "-d", dir],
  ...(RUN_MULTI_GIB
    ? {
        "7z": (zip: string, dir: string) => ["x", "-bso0", "-bsp0", `-o${dir}`, zip],
        bsdtar: (zip: string, dir: string) => ["-xf", zip, "-C", dir],
      }
    : {}),
};

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  // A stream per file is slow when there are 66,000 small ones.
  if (statSync(path).size <= MIB) return hash.update(readFileSync(path)).digest("hex");
  for await (const chunk of createReadStream(path, { highWaterMark: MIB })) hash.update(chunk);
  return hash.digest("hex");
}

async function hashTree(root: string): Promise<Hashes> {
  const out: Hashes = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    out.set(relative(root, abs), await sha256File(abs));
  }
  return out;
}

/** Raw end-of-archive counts, including the ZIP64 record when there is one. */
async function readEndRecords(zipPath: string) {
  const { size } = await stat(zipPath);
  const file = await open(zipPath);
  try {
    const tail = Buffer.alloc(98);
    await file.read(tail, 0, 98, size - 98);
    expect(tail.readUInt32LE(76)).toBe(0x06054b50);
    const zip64 = tail.readUInt32LE(0) === 0x06064b50;
    return {
      entries: tail.readUInt16LE(86),
      zip64Entries: zip64 ? Number(tail.readBigUInt64LE(32)) : null,
      zip64DirectoryOffset: zip64 ? Number(tail.readBigUInt64LE(48)) : null,
    };
  } finally {
    await file.close();
  }
}

describe("large company exports", () => {
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_CONNECTION_SECRETS_KEY",
  ] as const;
  const prevEnv: Record<string, string | undefined> = {};
  let work: string;
  let orgRoot: string;
  const orgId = "org_export_large";

  beforeEach(async () => {
    for (const key of envKeys) prevEnv[key] = process.env[key];
    work = await mkdtemp(join(tmpdir(), "clawql-export-large-"));
    const home = join(work, "home");
    orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory", "bulk"), { recursive: true });
    await mkdir(join(orgRoot, "Documents"), { recursive: true });
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "a".repeat(64);
  });

  afterEach(async () => {
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    await rm(work, { recursive: true, force: true });
  });

  async function addNotes(count: number, expected: Hashes): Promise<void> {
    for (let i = 0; i < count; i += 500) {
      await Promise.all(
        Array.from({ length: Math.min(500, count - i) }, async (_, j) => {
          const name = `n-${String(i + j).padStart(6, "0")}.md`;
          const text = `# Note ${i + j}\n`;
          expected.set(`notes/bulk/${name}`, createHash("sha256").update(text).digest("hex"));
          await writeFile(join(orgRoot, "Memory", "bulk", name), text);
        })
      );
    }
  }

  /** Repeats one random block, so a file is quick to write but its content is still checked. */
  async function addOriginal(ext: string, bytes: number, expected: Hashes): Promise<void> {
    const block = createHash("sha512").update(`${ext}:${bytes}`).digest();
    const chunk = Buffer.alloc(MIB, block);
    const tempPath = join(orgRoot, "Documents", "pending");
    const hash = createHash("sha256");
    const file = await open(tempPath, "w");
    for (let written = 0; written < bytes; written += chunk.length) {
      const piece = chunk.subarray(0, Math.min(chunk.length, bytes - written));
      hash.update(piece);
      await file.write(piece);
    }
    await file.close();
    const sha = hash.digest("hex");
    await rename(tempPath, join(orgRoot, "Documents", `${sha}.${ext}`));
    const note = `---\nsha256: ${sha}\n---\n# ${ext} original\n`;
    await writeFile(join(orgRoot, "Memory", `${sha}.md`), note);
    expected.set(`documents/originals/${sha}.${ext}`, sha);
    expected.set(`notes/${sha}.md`, createHash("sha256").update(note).digest("hex"));
  }

  function adminSession(): ManagedSession {
    const authTime = Math.floor(Date.now() / 1000);
    const jwt = Buffer.from(JSON.stringify({ auth_time: authTime })).toString("base64url");
    return {
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      accessToken: `e30.${jwt}.sig`,
      userId: "user-admin",
      orgId,
      role: "Org admin",
    };
  }

  const startExport = (session: ManagedSession, deps?: OrgExportDeps) =>
    startOrgExportJobEffect({
      session,
      scope: "org",
      env: process.env,
      runInBackground: false,
      deps,
    });

  async function exportAndDownload(): Promise<{ zipPath: string; includedFiles: string[] }> {
    const session = adminSession();
    const job = await Effect.runPromise(startExport(session));
    expect(job.status).toBe("ready");

    const handle = await Effect.runPromise(
      openOrgExportDownloadEffect({ session, exportId: job.exportId, env: process.env })
    );
    const response = streamExportDownloadResponse(handle);
    const zipPath = join(work, "export.zip");
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(zipPath)
    );
    const { size } = await stat(zipPath);
    expect(response.headers.get("content-length")).toBe(String(size));
    expect(job.sizeBytes).toBe(size);
    return { zipPath, includedFiles: [...(job.report?.includedFiles ?? [])] };
  }

  /** Every reader must see exactly the reported files, with the content that went in. */
  async function expectCompleteInEveryReader(
    zipPath: string,
    includedFiles: string[],
    expected: Hashes
  ): Promise<void> {
    const python = new Map<string, string>(
      Object.entries(
        JSON.parse(
          execFileSync("python3", ["-c", PYTHON_READER, zipPath], {
            encoding: "utf8",
            maxBuffer: GIB / 4,
          })
        ) as Record<string, string>
      )
    );
    expect([...python.keys()].sort()).toEqual([...includedFiles].sort());
    const wrong = [...expected].filter(([name, sha]) => python.get(name) !== sha);
    expect(wrong).toEqual([]);

    for (const [tool, args] of Object.entries(EXTRACTORS)) {
      const dir = join(work, `out-${tool}`);
      await mkdir(dir);
      execFileSync(tool, [...args(zipPath, dir)], { stdio: ["ignore", "ignore", "inherit"] });
      const extracted = await hashTree(dir);
      expect(extracted.size, tool).toBe(python.size);
      const differs = [...python].filter(([name, sha]) => extracted.get(name) !== sha);
      expect(differs, tool).toEqual([]);
      await rm(dir, { recursive: true });
    }
  }

  it("holds every file when an export has more than 65,535 files and more than 100 MiB", async () => {
    const expected: Hashes = new Map();
    await addNotes(66_000, expected);
    await addOriginal("pdf", 101 * MIB, expected);

    const { zipPath, includedFiles } = await exportAndDownload();
    expect((await stat(zipPath)).size).toBeGreaterThan(100 * MIB);
    const end = await readEndRecords(zipPath);
    expect(end).toMatchObject({ entries: 0xffff, zip64Entries: includedFiles.length });
    await expectCompleteInEveryReader(zipPath, includedFiles, expected);
  }, 600_000);

  it("keeps small exports free of ZIP64 records so any tool can open them", async () => {
    const expected: Hashes = new Map();
    await addNotes(3, expected);
    const { zipPath, includedFiles } = await exportAndDownload();
    const end = await readEndRecords(zipPath);
    expect(end).toMatchObject({ entries: includedFiles.length, zip64Entries: null });
    await expectCompleteInEveryReader(zipPath, includedFiles, expected);
  });

  it("resolves an fflate release that writes ZIP64 and does not corrupt streamed files", () => {
    const pkgPath = createRequire(import.meta.url).resolve("fflate/package.json");
    const { version } = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => parseInt(part, 10));
    expect(
      major * 1e6 + minor * 1e3 + patch,
      `fflate ${version} is older than 0.8.4`
    ).toBeGreaterThanOrEqual(8_004);
  });

  it("fails with a clear message and saves nothing when text passes Node's string limit", async () => {
    const outcome = "x".repeat(64 * MIB);
    const listManagedAuditEffect = (() =>
      Effect.succeed({
        source: "live",
        entries: Array.from({ length: 9 }, () => ({ outcome })),
      })) as unknown as NonNullable<OrgExportDeps["listManagedAuditEffect"]>;
    const err = await Effect.runPromise(
      startExport(adminSession(), { listManagedAuditEffect }).pipe(Effect.flip)
    );
    expect(err.code).toBe("export_text_too_large");
    expect(err.message).toContain("over the 512 MB limit. No export file was saved.");
    expect(await readdir(join(orgRoot, ".exports"))).toEqual([]);
  }, 60_000);

  it.runIf(RUN_MULTI_GIB)(
    "holds every file when entries and offsets pass 4 GiB",
    async () => {
      const expected: Hashes = new Map();
      await addNotes(66_000, expected);
      await addOriginal("pdf", 4 * GIB + 12_345, expected);
      await addOriginal("csv", 4 * GIB + 54_321, expected);
      await addOriginal("png", 4 * GIB - 1, expected);
      await addOriginal("docx", 7 * MIB, expected);

      const peakBefore = process.resourceUsage().maxRSS;
      const { zipPath, includedFiles } = await exportAndDownload();
      const peakAfter = process.resourceUsage().maxRSS;
      const end = await readEndRecords(zipPath);
      expect(end.zip64DirectoryOffset).toBeGreaterThan(4 * GIB);
      expect(end.zip64Entries).toBe(includedFiles.length);
      console.info(
        `zip ${(await stat(zipPath)).size} bytes, ${includedFiles.length} files, ` +
          `peak RSS ${Math.round(peakBefore / 1024)} MiB before, ${Math.round(peakAfter / 1024)} MiB after`
      );
      await expectCompleteInEveryReader(zipPath, includedFiles, expected);
    },
    60 * 60_000
  );
});

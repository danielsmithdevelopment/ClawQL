import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  applyBackupErasureTombstones,
  readBackupErasureTombstones,
  recordErasedNoteTombstone,
  recordErasedOrgTombstone,
} from "./backup-erasure-tombstones.js";
import {
  getBackupObject,
  listBackupObjects,
  putBackupObject,
  verifyBackupBucketLock,
} from "./backup-object-store.js";

type StoredObj = {
  readonly body: Buffer;
  readonly contentMd5?: string;
  readonly authHeader?: string;
};

const s3Objects = new Map<string, StoredObj>();
let s3LockXml: string | null = null;
let s3LockStatus = 200;
let s3FailNextPut = false;
let r2ResponseStatus = 200;
let r2ResponseBody: unknown = { success: true, result: { rules: [] } };

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

let mockServer: ReturnType<typeof createServer>;
let baseUrl = "";
const tempDirs: string[] = [];

beforeAll(async () => {
  mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // Cloudflare R2 bucket lock API mock: /r2-api/accounts/:acct/r2/buckets/:bucket/lock
    if (url.pathname.startsWith("/r2-api/accounts/")) {
      res.statusCode = r2ResponseStatus;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(r2ResponseBody));
      return;
    }

    // S3 Object Lock configuration: GET /<bucket>?object-lock
    if (req.method === "GET" && url.searchParams.has("object-lock")) {
      res.statusCode = s3LockStatus;
      res.setHeader("content-type", "application/xml");
      res.end(s3LockXml ?? "<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>");
      return;
    }

    // S3 ListObjectsV2: GET /<bucket>?list-type=2&prefix=...
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const bucket = url.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
      const prefix = url.searchParams.get("prefix") ?? "";
      const matched: string[] = [];
      for (const full of s3Objects.keys()) {
        if (!full.startsWith(`${bucket}/`)) continue;
        const key = full.slice(bucket.length + 1);
        if (key.startsWith(prefix)) matched.push(key);
      }
      matched.sort();
      const contents = matched
        .map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`)
        .join("");
      res.statusCode = 200;
      res.setHeader("content-type", "application/xml");
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`
      );
      return;
    }

    // S3 PUT /<bucket>/<key>
    const pathKey = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    if (req.method === "PUT") {
      const body = await readBody(req);
      if (s3FailNextPut) {
        s3FailNextPut = false;
        res.statusCode = 500;
        res.end("<Error><Code>InternalError</Code></Error>");
        return;
      }
      s3Objects.set(pathKey, {
        body,
        contentMd5: req.headers["content-md5"] as string | undefined,
        authHeader: req.headers.authorization,
      });
      res.statusCode = 200;
      res.end();
      return;
    }

    // S3 GET /<bucket>/<key>
    if (req.method === "GET") {
      const found = s3Objects.get(pathKey);
      if (!found) {
        res.statusCode = 404;
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.statusCode = 200;
      res.end(found.body);
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = mockServer.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected mock server address");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

afterEach(async () => {
  s3Objects.clear();
  s3LockXml = null;
  s3LockStatus = 200;
  s3FailNextPut = false;
  r2ResponseStatus = 200;
  r2ResponseBody = { success: true, result: { rules: [] } };
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function s3Env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CLAWQL_BACKUP_BUCKET: "clawql-backups-test",
    CLAWQL_BACKUP_ENDPOINT: baseUrl,
    CLAWQL_BACKUP_REGION: "us-east-1",
    CLAWQL_BACKUP_PREFIX: "clawql-backups",
    CLAWQL_BACKUP_ACCESS_KEY_ID: "test-access-key",
    CLAWQL_BACKUP_SECRET_ACCESS_KEY: "test-secret-key",
    ...extra,
  };
}

describe("backup object store & bucket lock verification (T32 items 6 & 7)", () => {
  it("uploads with SigV4 + Content-MD5, lists, and downloads back byte-for-byte", async () => {
    const env = s3Env();
    const payload = Buffer.from("encrypted-backup-payload-bytes", "utf8");
    const put = await putBackupObject({ key: "daily/test.tar.gz.enc", body: payload, env });
    expect(put.key).toBe("clawql-backups/daily/test.tar.gz.enc");

    const stored = s3Objects.get("clawql-backups-test/clawql-backups/daily/test.tar.gz.enc");
    expect(stored?.contentMd5).toBeTruthy();
    expect(stored?.authHeader).toContain("AWS4-HMAC-SHA256");

    const listed = await listBackupObjects({ prefix: "daily/", env });
    expect(listed).toEqual(["clawql-backups/daily/test.tar.gz.enc"]);

    const got = await getBackupObject({ key: "daily/test.tar.gz.enc", env });
    expect(got.body.equals(payload)).toBe(true);
    expect(got.sha256).toBe(put.sha256);
  });

  it("verifies S3 Object Lock (pass for GOVERNANCE/COMPLIANCE >= 35d; fail when disabled or short)", async () => {
    const env = s3Env({ CLAWQL_BACKUP_LOCK_PROVIDER: "s3", CLAWQL_BACKUP_RETENTION_DAYS: "35" });

    s3LockStatus = 200;
    s3LockXml = `<?xml version="1.0" encoding="UTF-8"?>
      <ObjectLockConfiguration>
        <ObjectLockEnabled>Enabled</ObjectLockEnabled>
        <Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>35</Days></DefaultRetention></Rule>
      </ObjectLockConfiguration>`;
    const okGov = await verifyBackupBucketLock({ env });
    expect(okGov.provider).toBe("s3");
    expect(okGov.mode).toBe("GOVERNANCE");
    expect(okGov.retentionDays).toBe(35);

    s3LockXml = `<ObjectLockConfiguration>
      <ObjectLockEnabled>Enabled</ObjectLockEnabled>
      <Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Years>1</Years></DefaultRetention></Rule>
    </ObjectLockConfiguration>`;
    const okYears = await verifyBackupBucketLock({ env });
    expect(okYears.mode).toBe("COMPLIANCE");
    expect(okYears.retentionDays).toBe(365);

    // Retention too short (< 35d) -> fail
    s3LockXml = `<ObjectLockConfiguration>
      <ObjectLockEnabled>Enabled</ObjectLockEnabled>
      <Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>14</Days></DefaultRetention></Rule>
    </ObjectLockConfiguration>`;
    await expect(verifyBackupBucketLock({ env })).rejects.toThrow(
      /below required minimum 35 days/i
    );

    // Missing Object Lock -> fail
    s3LockStatus = 404;
    s3LockXml = `<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>`;
    await expect(verifyBackupBucketLock({ env })).rejects.toThrow(/Object Lock check failed/i);
  });

  it("verifies Cloudflare R2 bucket lock rules (pass for enabled Age>=35d or Indefinite; fail for disabled, short, or wrong prefix)", async () => {
    const env = s3Env({
      CLAWQL_BACKUP_LOCK_PROVIDER: "r2",
      CLAWQL_R2_ACCOUNT_ID: "acct_123",
      CLAWQL_R2_API_TOKEN: "r2-api-token",
      CLAWQL_R2_API_BASE_URL: `${baseUrl}/r2-api`,
      CLAWQL_BACKUP_RETENTION_DAYS: "35",
    });

    // Pass: Age >= 35 days covering prefix
    r2ResponseStatus = 200;
    r2ResponseBody = {
      success: true,
      result: {
        rules: [
          {
            id: "lock-backups-35d",
            prefix: "clawql-backups/",
            enabled: true,
            condition: { type: "Age", maxAgeSeconds: 35 * 86_400 },
          },
        ],
      },
    };
    const okAge = await verifyBackupBucketLock({ env });
    expect(okAge.provider).toBe("r2");
    expect(okAge.mode).toBe("R2_AGE");
    expect(okAge.retentionDays).toBe(35);

    // Pass: Indefinite rule with root prefix ""
    r2ResponseBody = {
      success: true,
      result: {
        rules: [
          {
            id: "lock-all-indefinite",
            prefix: "",
            enabled: true,
            condition: { type: "Indefinite" },
          },
        ],
      },
    };
    const okIndef = await verifyBackupBucketLock({ env });
    expect(okIndef.indefinite).toBe(true);

    // Fail: rule disabled
    r2ResponseBody = {
      success: true,
      result: {
        rules: [
          {
            id: "disabled-rule",
            prefix: "",
            enabled: false,
            condition: { type: "Indefinite" },
          },
        ],
      },
    };
    await expect(verifyBackupBucketLock({ env })).rejects.toThrow(/no enabled lock rule/i);

    // Fail: prefix mismatch
    r2ResponseBody = {
      success: true,
      result: {
        rules: [
          {
            id: "other-prefix",
            prefix: "unrelated-prefix/",
            enabled: true,
            condition: { type: "Indefinite" },
          },
        ],
      },
    };
    await expect(verifyBackupBucketLock({ env })).rejects.toThrow(/no enabled lock rule/i);

    // Fail: Age too short (7d < 35d)
    r2ResponseBody = {
      success: true,
      result: {
        rules: [
          {
            id: "short-age",
            prefix: "",
            enabled: true,
            condition: { type: "Age", maxAgeSeconds: 7 * 86_400 },
          },
        ],
      },
    };
    await expect(verifyBackupBucketLock({ env })).rejects.toThrow(/no enabled lock rule/i);
  });

  it("uploads encrypted tombstones to CLAWQL_BACKUP_BUCKET immediately, fails closed on bucket error, and recovers tombstones from bucket when local file is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-tomb-bucket-"));
    tempDirs.push(dir);
    const localTombPath = join(dir, "tombstones.enc.json");
    const env = s3Env({
      CLAWQL_ERASURE_TOMBSTONES_PATH: localTombPath,
      CLAWQL_ERASURE_TOMBSTONES_KEY: randomBytes(32).toString("base64"),
    });

    await recordErasedOrgTombstone({ orgId: "org_bucket_gone", deletionRef: "del_b1", env });
    await recordErasedNoteTombstone({
      orgId: "org_bucket_keep",
      notePath: "Memory/uploads/bucket-erased.md",
      originalRelPath:
        "Documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf",
      env,
    });

    const uploadedKeys = Array.from(s3Objects.keys()).filter((k) =>
      k.includes("/tombstones/entries/")
    );
    expect(uploadedKeys).toHaveLength(2);
    for (const k of uploadedKeys) {
      const raw = s3Objects.get(k)!.body.toString("utf8");
      expect(raw).toContain("clawql-tombstones-enc-v1");
      expect(raw).not.toContain("org_bucket_gone");
      expect(raw).not.toContain("bucket-erased.md");
    }

    // Fail closed when bucket PUT returns 500
    s3FailNextPut = true;
    await expect(
      recordErasedNoteTombstone({
        orgId: "org_bucket_keep",
        notePath: "Memory/uploads/must-abort.md",
        env,
      })
    ).rejects.toThrow(/PUT failed/i);

    // Recover tombstones purely from the bucket when local file is missing
    const missingLocalPath = join(dir, "does-not-exist.enc.json");
    const recovered = await readBackupErasureTombstones({
      tombstonesPath: missingLocalPath,
      env: { ...env, CLAWQL_ERASURE_TOMBSTONES_PATH: missingLocalPath },
    });
    expect(recovered.entries.some((e) => e.kind === "org" && e.orgId === "org_bucket_gone")).toBe(
      true
    );
    expect(
      recovered.entries.some(
        (e) => e.kind === "note" && e.notePath === "Memory/uploads/bucket-erased.md"
      )
    ).toBe(true);

    // Replay from bucket-only tombstones deletes the resurrected files cleanly
    const restoredHome = join(dir, "restored-from-bucket");
    const report = await applyBackupErasureTombstones({
      tombstonesPath: missingLocalPath,
      targetHome: restoredHome,
      env: { ...env, CLAWQL_HOME: restoredHome, CLAWQL_ERASURE_TOMBSTONES_PATH: missingLocalPath },
    });
    expect(report.erasedOrgsApplied).toEqual(["org_bucket_gone"]);
    expect(report.erasedNotesApplied.map((n) => n.notePath)).toEqual([
      "Memory/uploads/bucket-erased.md",
    ]);
  });
});

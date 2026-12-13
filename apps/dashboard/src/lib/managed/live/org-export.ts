/**
 * Managed console org data export — billing-admin zip of the contained org home
 * (secrets stripped) plus key metadata and the audit log view.
 */
import {
  OrgIdPathError,
  resolveContainedOrgHomeEffect,
  sanitizeOrgIdEffect,
} from "clawql-core";
import { Effect } from "effect";
import { zipSync, strToU8 } from "fflate";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import type { ManagedSession } from "@/lib/managed/session";

export class OrgExportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "OrgExportError";
    this.status = status;
    this.code = code;
  }
}

export type OrgExportResult = {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType: "application/zip";
  readonly fileCount: number;
  readonly redactedFieldCount: number;
  readonly skippedFiles: number;
};

/** JSON object keys whose values must never leave the server as plaintext. */
const SECRET_FIELD_RE =
  /^(secret|password|passwd|passphrase|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|raw[_-]?secret|api[_-]?key|bearer|authorization|credential|credentials)$/i;

/** Hashes / prefixes already shown in the console are allowed. */
const ALLOWED_SECRET_ADJACENT_RE =
  /^(secretHash|secret_hash|salt|keyPrefix|key_prefix|prefix|lastFour|last_four|id)$/i;

/** Relative paths that must not appear in the zip at all. */
const SKIP_PATH_RE =
  /(^|[/\\])(\.env([./].*)?|.*\.(pem|p12|pfx|key)|id_rsa|id_ed25519|credentials\.secret)([/\\]|$)/i;

const REDACTED = "[REDACTED]";

export const resolveClawqlHomeForExport = (
  env: NodeJS.ProcessEnv = process.env,
): string => env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");

export const resolveOrgExportRootEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = resolveClawqlHomeForExport(env);
    const orgId = yield* sanitizeOrgIdEffect(input.orgId).pipe(
      Effect.mapError(mapOrgIdPathError),
    );
    return yield* resolveContainedOrgHomeEffect({ home, orgId }).pipe(
      Effect.mapError(mapOrgIdPathError),
    );
  });

const mapOrgIdPathError = (err: OrgIdPathError): OrgExportError =>
  new OrgExportError(
    err.detail ?? `invalid org id for export (${err.reason})`,
    err.reason === "org_required" ? 400 : 400,
    err.reason === "path_escape" ? "path_escape" : "org_invalid",
  );

/** True when `candidate` is the org root or a strict child (no escape). */
export const isPathContainedInOrgHome = (
  orgRootAbs: string,
  candidateAbs: string,
): boolean => {
  const root = resolve(orgRootAbs);
  const candidate = resolve(candidateAbs);
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
};

export const shouldSkipExportPath = (relativePath: string): boolean =>
  SKIP_PATH_RE.test(relativePath.replace(/\\/g, "/"));

export const redactSecretFields = (
  value: unknown,
  stats: { redacted: number },
): unknown => {
  if (Array.isArray(value)) {
    return value.map((v) => redactSecretFields(v, stats));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (ALLOWED_SECRET_ADJACENT_RE.test(k)) {
        out[k] = v;
        continue;
      }
      if (SECRET_FIELD_RE.test(k)) {
        out[k] = REDACTED;
        stats.redacted += 1;
        continue;
      }
      // Env-style secret keys (OPENAI_API_KEY, STRIPE_SECRET_KEY, …).
      if (/(_SECRET|_TOKEN|_PASSWORD|_PASS|_PRIVATE_KEY|_API_KEY)$/i.test(k) && typeof v === "string") {
        out[k] = REDACTED;
        stats.redacted += 1;
        continue;
      }
      out[k] = redactSecretFields(v, stats);
    }
    return out;
  }
  if (typeof value === "string" && looksLikeRawApiKeySecret(value)) {
    stats.redacted += 1;
    return REDACTED;
  }
  return value;
};

/** Full `cqk_<id>_<secretPart>` shown once at issue — never re-export. */
export const looksLikeRawApiKeySecret = (value: string): boolean => {
  const t = value.trim();
  if (!t.startsWith("cqk_")) return false;
  const parts = t.split("_");
  // cqk + idHex + secretPart
  return parts.length >= 3 && (parts[2]?.length ?? 0) >= 8;
};

const readOrgTreeEffect = (input: {
  readonly orgRoot: string;
}): Effect.Effect<
  {
    readonly files: Record<string, Uint8Array>;
    readonly redactedFieldCount: number;
    readonly skippedFiles: number;
  },
  OrgExportError
> =>
  Effect.tryPromise({
    try: async () => {
      const files: Record<string, Uint8Array> = {};
      const stats = { redacted: 0 };
      let skippedFiles = 0;
      const orgRoot = resolve(input.orgRoot);

      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (cause: unknown) {
          const code = (cause as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") return;
          throw cause;
        }
        for (const entry of entries) {
          const abs = join(dir, entry.name);
          if (!isPathContainedInOrgHome(orgRoot, abs)) {
            skippedFiles += 1;
            continue;
          }
          if (entry.isDirectory()) {
            await walk(abs);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = relative(orgRoot, abs).split(sep).join("/");
          if (!rel || rel.startsWith("..")) {
            skippedFiles += 1;
            continue;
          }
          if (shouldSkipExportPath(rel)) {
            skippedFiles += 1;
            continue;
          }
          const buf = await readFile(abs);
          const lower = rel.toLowerCase();
          if (lower.endsWith(".json") || lower.endsWith(".jsonl")) {
            const text = buf.toString("utf8");
            if (lower.endsWith(".jsonl")) {
              const lines = text.split("\n").map((line) => {
                if (!line.trim()) return line;
                try {
                  const parsed = JSON.parse(line) as unknown;
                  return JSON.stringify(redactSecretFields(parsed, stats));
                } catch {
                  return line.includes("cqk_") && looksLikeRawApiKeySecret(
                    line.match(/cqk_[^\s"',}]+/)?.[0] ?? "",
                  )
                    ? REDACTED
                    : line;
                }
              });
              files[`org-home/${rel}`] = strToU8(lines.join("\n"));
            } else {
              try {
                const parsed = JSON.parse(text) as unknown;
                const redacted = redactSecretFields(parsed, stats);
                files[`org-home/${rel}`] = strToU8(`${JSON.stringify(redacted, null, 2)}\n`);
              } catch {
                files[`org-home/${rel}`] = new Uint8Array(buf);
              }
            }
          } else {
            files[`org-home/${rel}`] = new Uint8Array(buf);
          }
        }
      };

      const st = await stat(orgRoot).catch((cause: unknown) => {
        const code = (cause as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return null;
        throw cause;
      });
      if (st?.isDirectory()) {
        await walk(orgRoot);
      }

      return {
        files,
        redactedFieldCount: stats.redacted,
        skippedFiles,
      };
    },
    catch: (cause) =>
      new OrgExportError(
        cause instanceof Error ? cause.message : "failed to read org home for export",
        500,
        "export_read_failed",
      ),
  });

const extractKeyMetadata = (
  files: Record<string, Uint8Array>,
): readonly Record<string, unknown>[] => {
  const raw = files["org-home/Auth/api-keys.json"];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as {
      keys?: readonly Record<string, unknown>[];
    };
    const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
    return keys.map((k) => {
      const stats = { redacted: 0 };
      const cleaned = redactSecretFields(k, stats) as Record<string, unknown>;
      // Never include a plaintext secret field even if redaction missed a synonym.
      const { secret: _secret, ...rest } = cleaned as Record<string, unknown> & {
        secret?: unknown;
      };
      void _secret;
      return {
        id: rest.id,
        label: rest.label,
        subjectId: rest.subjectId,
        role: rest.role,
        scope: rest.scope,
        orgId: rest.orgId,
        teamId: rest.teamId,
        createdAt: rest.createdAt,
        expiresAt: rest.expiresAt,
        revokedAt: rest.revokedAt,
        lastUsedAt: rest.lastUsedAt,
        // Hashes / salt / prefix only — already console-safe.
        secretHash: rest.secretHash,
        salt: rest.salt,
        keyPrefix: rest.keyPrefix ?? rest.prefix,
      };
    });
  } catch {
    return [];
  }
};

export const buildOrgDataExportZipEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgExportResult, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(mapOrgIdPathError),
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });

    const tree = yield* readOrgTreeEffect({ orgRoot });
    const audit = yield* listManagedAuditEffect({ orgId, env });
    const keyMetadata = extractKeyMetadata(tree.files);

    const exportedAt = new Date().toISOString();
    const manifest = {
      version: 1,
      kind: "clawql_org_data_export",
      exportedAt,
      orgId,
      orgName: input.session.orgName,
      exportedBy: {
        userId: input.session.userId,
        email: input.session.email,
        role: input.session.role,
      },
      notes: [
        "Org home files are included under org-home/ with secret fields redacted.",
        "API key plaintext secrets are never included; secretHash/salt/prefix are allowed.",
        "audit-view.json is the managed console audit feed for this org (not the full WORM store).",
      ],
      counts: {
        orgHomeFiles: Object.keys(tree.files).length,
        redactedFieldCount: tree.redactedFieldCount,
        skippedFiles: tree.skippedFiles,
        keyMetadataCount: keyMetadata.length,
        auditEntryCount: audit.entries.length,
      },
    };

    const zipFiles: Record<string, Uint8Array> = {
      ...tree.files,
      "metadata/export-manifest.json": strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
      "metadata/api-keys.json": strToU8(`${JSON.stringify({ version: 1, keys: keyMetadata }, null, 2)}\n`),
      "metadata/audit-view.json": strToU8(
        `${JSON.stringify(
          {
            source: audit.source,
            entries: audit.entries,
            incident: audit.incident,
          },
          null,
          2,
        )}\n`,
      ),
    };

    const bytes = yield* Effect.try({
      try: () => zipSync(zipFiles, { level: 6 }),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "zip failed",
          500,
          "export_zip_failed",
        ),
    });

    yield* appendManagedAuditRuntimeEffect({
      orgId,
      actor: input.session.displayName || input.session.email,
      action: "org.export",
      outcome: `Exported org data zip (${Object.keys(zipFiles).length} entries)`,
      tone: "ok",
    });

    const day = exportedAt.slice(0, 10);
    return {
      filename: `clawql-org-export-${orgId}-${day}.zip`,
      bytes,
      contentType: "application/zip" as const,
      fileCount: Object.keys(zipFiles).length,
      redactedFieldCount: tree.redactedFieldCount,
      skippedFiles: tree.skippedFiles,
    };
  });

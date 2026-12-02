/**
 * Vault paths / note types that feed gateway policy (C19).
 * Enforced on the shared vault write path so ingest, edit, sync, and import
 * cannot bypass the denylist.
 *
 * Defense in depth: no in-repo Panguard/mandate loader reads these paths today;
 * the denylist protects the convention and future loaders.
 *
 * Effect-primary predicates; keep the list small and explicit.
 */

import { Effect } from "effect";

/** Vault-relative prefixes under `Memory/` that are policy-feeding. */
export const POLICY_PROTECTED_VAULT_PREFIXES = [
  "Memory/policy/",
  "Memory/panguard/",
  "Memory/mandates/",
  "Memory/mandate/",
  "Memory/agent-instructions/",
  "Memory/agent-instruction/",
  "Memory/rules/",
  "Memory/atr/",
] as const;

/** Basename patterns (case-insensitive) treated as policy notes anywhere under Memory/. */
export const POLICY_PROTECTED_BASENAME_RE =
  /^(panguard|mandate|mandates|agent-instructions?|atr-rules?|policy-rules?)\b/i;

/** OKF `type` values that mark a note as policy-feeding even outside prefix paths. */
export const POLICY_PROTECTED_OKF_TYPES = new Set([
  "policy",
  "panguard_rule",
  "panguard-rules",
  "mandate",
  "mandate_template",
  "agent_instruction",
  "agent-instructions",
  "atr_rule",
]);

export type PolicyPathRefuseReason = "policy_path_prefix" | "policy_basename" | "policy_okf_type";

export type PolicyPathCheck = {
  readonly protected: boolean;
  readonly reason?: PolicyPathRefuseReason;
  readonly detail?: string;
};

/** Thrown by {@link writeVaultTextFileAtomicEffect} when C19 refuses the write. */
export class PolicyVaultWriteRefusedError extends Error {
  readonly code = "policy_path_refused" as const;
  readonly check: PolicyPathCheck;

  constructor(check: PolicyPathCheck) {
    super(check.detail ?? "Refusing write of policy-feeding vault note (C19)");
    this.name = "PolicyVaultWriteRefusedError";
    this.check = check;
  }
}

function normalizeVaultRel(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

/** Best-effort OKF `type` from Markdown frontmatter (no full YAML parse). */
export function extractOkfTypeFromMarkdownEffect(
  markdown: string
): Effect.Effect<string | undefined> {
  return Effect.sync(() => {
    if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) return undefined;
    const end = markdown.indexOf("\n---\n", 4);
    const endAlt = end === -1 ? markdown.indexOf("\n---\r\n", 4) : end;
    if (endAlt === -1) return undefined;
    const fm = markdown.slice(4, endAlt);
    const m = fm.match(/^type:\s*(.+)$/m);
    if (!m?.[1]) return undefined;
    let raw = m[1].trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1);
    }
    return raw.trim() || undefined;
  });
}

/** True when the vault-relative path is under a policy prefix or basename. */
export function isPolicyProtectedVaultPathEffect(path: string): Effect.Effect<PolicyPathCheck> {
  return Effect.sync(() => {
    const rel = normalizeVaultRel(path);
    for (const prefix of POLICY_PROTECTED_VAULT_PREFIXES) {
      if (rel === prefix.slice(0, -1) || rel.startsWith(prefix)) {
        return {
          protected: true,
          reason: "policy_path_prefix" as const,
          detail: `Refusing write under policy path prefix ${prefix}`,
        };
      }
    }
    const base = rel.split("/").pop() ?? "";
    const stem = base.replace(/\.(md|cqk)$/i, "");
    if (POLICY_PROTECTED_BASENAME_RE.test(stem)) {
      return {
        protected: true,
        reason: "policy_basename" as const,
        detail: `Refusing write of policy basename ${stem}`,
      };
    }
    return { protected: false };
  });
}

/** Promise façade. */
export async function isPolicyProtectedVaultPath(path: string): Promise<PolicyPathCheck> {
  return Effect.runPromise(isPolicyProtectedVaultPathEffect(path));
}

/** True when OKF type marks the note as policy-feeding. */
export function isPolicyProtectedOkfTypeEffect(
  type: string | undefined
): Effect.Effect<PolicyPathCheck> {
  return Effect.sync(() => {
    const t = type?.trim().toLowerCase();
    if (!t) return { protected: false };
    if (POLICY_PROTECTED_OKF_TYPES.has(t)) {
      return {
        protected: true,
        reason: "policy_okf_type" as const,
        detail: `Refusing write of policy OKF type ${t}`,
      };
    }
    return { protected: false };
  });
}

/** Combine path + OKF type checks (path first). */
export function assertEditableVaultNoteEffect(input: {
  readonly path: string;
  readonly okfType?: string;
}): Effect.Effect<PolicyPathCheck> {
  return Effect.gen(function* () {
    const byPath = yield* isPolicyProtectedVaultPathEffect(input.path);
    if (byPath.protected) return byPath;
    return yield* isPolicyProtectedOkfTypeEffect(input.okfType);
  });
}

/**
 * Shared vault write gate (C19): path denylist + OKF type in the body about to be written.
 * Call from every Markdown/CQK vault write (ingest, edit, import, sync pull).
 */
export function assertVaultWriteAllowedEffect(input: {
  readonly path: string;
  readonly content?: string;
}): Effect.Effect<PolicyPathCheck> {
  return Effect.gen(function* () {
    const byPath = yield* isPolicyProtectedVaultPathEffect(input.path);
    if (byPath.protected) return byPath;
    if (input.content == null) return { protected: false };
    const okfType = yield* extractOkfTypeFromMarkdownEffect(input.content);
    return yield* isPolicyProtectedOkfTypeEffect(okfType);
  });
}

/** Promise façade. */
export async function assertVaultWriteAllowed(input: {
  readonly path: string;
  readonly content?: string;
}): Promise<PolicyPathCheck> {
  return Effect.runPromise(assertVaultWriteAllowedEffect(input));
}

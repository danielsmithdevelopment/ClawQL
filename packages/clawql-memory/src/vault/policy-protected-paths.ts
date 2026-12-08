/**
 * Vault paths / note types that feed gateway policy (C19).
 * Enforced on the shared vault write path so ingest, edit, sync, and import
 * cannot bypass the denylist.
 *
 * Defense in depth: no in-repo Panguard/mandate loader reads these paths today;
 * the denylist protects the convention and future loaders.
 *
 * OKF `type` is read with the same parser as note readers (`parseVaultFrontmatter`)
 * so escape decoding and last-key semantics stay aligned. Repeated top-level
 * `type:` keys are refused outright (CC1).
 *
 * CC3/BB4: path and OKF-type spelling (NFKC, `_`→`-`, case, trailing `s`)
 * plus symlink resolution are applied before the denylist match so alternate
 * spellings / case / link aliases cannot slip past.
 *
 * Effect-primary predicates; keep the list small and explicit.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { parseVaultFrontmatter, splitFrontmatter } from "../okf/frontmatter.js";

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

/**
 * Canonical OKF `type` spellings (pre-normalize). Matching uses
 * {@link normalizeOkfTypeForPolicy} against {@link POLICY_PROTECTED_OKF_TYPES_NORMALIZED}.
 */
export const POLICY_PROTECTED_OKF_TYPES = new Set([
  "policy",
  "policies",
  "panguard_rule",
  "panguard-rules",
  "mandate",
  "mandate_template",
  "agent_instruction",
  "agent-instructions",
  "atr_rule",
]);

/**
 * Unicode dashes folded onto ASCII `-` before the denylist match.
 * U+2010 HYPHEN, U+2011 NON-BREAKING HYPHEN, U+2012 FIGURE DASH,
 * U+2013 EN DASH, U+2014 EM DASH, U+2015 HORIZONTAL BAR, U+2212 MINUS SIGN.
 * The review named U+2010 / U+2013 / U+2014; the adjacent dashes are the same bypass.
 */
const OKF_TYPE_DASH_OR_SPACE = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212_\s]+/g;

/**
 * CC3 spelling normalize for OKF types: NFKC, lower-case, `_` / Unicode dashes /
 * whitespace → `-` (runs collapsed), drop one trailing `s`
 * so `panguard-rule` / `Panguard_Rules` / `panguard—rule` / `policies` collide.
 */
export function normalizeOkfTypeForPolicy(type: string): string {
  let t = type
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(OKF_TYPE_DASH_OR_SPACE, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (t.endsWith("s") && t.length > 1) t = t.slice(0, -1);
  return t;
}

/** Denylist set after {@link normalizeOkfTypeForPolicy}. */
export const POLICY_PROTECTED_OKF_TYPES_NORMALIZED: ReadonlySet<string> = new Set(
  [...POLICY_PROTECTED_OKF_TYPES].map(normalizeOkfTypeForPolicy)
);
export type PolicyPathRefuseReason =
  "policy_path_prefix" | "policy_basename" | "policy_okf_type" | "duplicate_type_key";

export type PolicyPathCheck = {
  readonly protected: boolean;
  readonly reason?: PolicyPathRefuseReason;
  readonly detail?: string;
};

export type PolicyPathOptions = {
  /**
   * When set, also resolve symlinks under this vault root and re-check the
   * realpath-relative form (BB4). Path-only callers (sync preview without a
   * vault) omit this.
   */
  readonly vaultRoot?: string;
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

/** True when the path contains a `..` segment (before or after posix.normalize). */
export function vaultRelHasDotDot(path: string): boolean {
  const slashy = path.normalize("NFKC").replace(/\\/g, "/");
  if (slashy.split("/").includes("..")) return true;
  const norm = posix.normalize(slashy.replace(/^\/+/, ""));
  return norm === ".." || norm.startsWith("../") || norm.split("/").includes("..");
}

/**
 * CC3 spelling + path cleanup before denylist match:
 * NFKC, slash unify, strip leading `/`, posix.normalize, `_`→`-` per segment.
 * Does not lower-case (matching is case-insensitive separately).
 * Returns `""` when the path is empty after cleanup; callers must refuse `..`
 * via {@link vaultRelHasDotDot} before treating empty as unprotected.
 */
export function normalizeVaultRelForPolicy(path: string): string {
  if (vaultRelHasDotDot(path)) return "";
  const nfkc = path.normalize("NFKC");
  let rel = nfkc.replace(/\\/g, "/").replace(/^\/+/, "");
  rel = posix.normalize(rel);
  if (!rel || rel === ".") return "";
  rel = rel
    .split("/")
    .map((seg) => seg.replace(/_/g, "-"))
    .join("/");
  return rel.replace(/^\/+/, "");
}

function matchPolicyPath(relRaw: string): PolicyPathCheck {
  // Fail closed on `..` here — do not depend on resolveVaultPath later (CC3 nit).
  if (vaultRelHasDotDot(relRaw)) {
    return {
      protected: true,
      reason: "policy_path_prefix" as const,
      detail: "Refusing vault path containing .. (C19)",
    };
  }
  const rel = normalizeVaultRelForPolicy(relRaw);
  if (!rel) return { protected: false };
  const lower = rel.toLowerCase();
  for (const prefix of POLICY_PROTECTED_VAULT_PREFIXES) {
    const p = normalizeVaultRelForPolicy(prefix).toLowerCase();
    if (lower === p.slice(0, -1) || lower.startsWith(p)) {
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
}

/**
 * Collect vault-relative path forms to denylist-check: the spelling-normalized
 * input, plus the realpath-relative form when `vaultRoot` is set and resolvable.
 */
export function collectPolicyPathCandidates(path: string, vaultRoot?: string): readonly string[] {
  const normalized = normalizeVaultRelForPolicy(path);
  const out: string[] = [];
  if (normalized) out.push(normalized);

  if (!vaultRoot || !normalized) return out;

  try {
    const rootAbs = resolve(vaultRoot);
    const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
    const cleaned = path.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleaned || cleaned.split("/").some((p) => p === "..")) return out;

    // Resolve the deepest existing ancestor (file or parent dir), then append
    // the remaining segments so a symlink dir (Memory/notes → Memory/panguard)
    // is caught before the write lands.
    const parts = cleaned.split("/");
    let existingAbs = rootAbs;
    let resolvedUpTo = 0;
    for (let i = 0; i < parts.length; i++) {
      const candidate = join(existingAbs, parts[i]!);
      if (!existsSync(candidate)) break;
      try {
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || st.isDirectory() || st.isFile()) {
          existingAbs = realpathSync(candidate);
          resolvedUpTo = i + 1;
          continue;
        }
      } catch {
        break;
      }
      break;
    }
    const remainder = parts.slice(resolvedUpTo);
    const targetAbs = remainder.length === 0 ? existingAbs : join(existingAbs, ...remainder);
    let relFromRoot = relative(rootReal, targetAbs).split(sep).join("/");
    if (relFromRoot.startsWith("..")) {
      // Escapes vault after symlink — treat as protected (fail closed).
      out.push("Memory/panguard/__symlink_escape__");
      return out;
    }
    relFromRoot = normalizeVaultRelForPolicy(relFromRoot);
    if (relFromRoot && !out.includes(relFromRoot)) out.push(relFromRoot);
  } catch {
    // realpath failures: keep the string-normalized candidate only
  }
  return out;
}

/**
 * Count top-level `type:` lines in YAML frontmatter (not nested under another key).
 * Duplicate keys are a C19 bypass when gate and readers disagree on first vs last.
 */
export function countTopLevelFrontmatterTypeKeysEffect(markdown: string): Effect.Effect<number> {
  return Effect.sync(() => {
    const { frontmatter } = splitFrontmatter(markdown);
    if (!frontmatter) return 0;
    let count = 0;
    for (const line of frontmatter.split("\n")) {
      if (/^type:\s*/.test(line)) count++;
    }
    return count;
  });
}

/**
 * OKF `type` from Markdown — same parser as recall / OKF readers (`parseVaultFrontmatter`).
 * Decodes JSON-style escapes in quoted scalars (e.g. `\u005f` → `_`).
 */
export function extractOkfTypeFromMarkdownEffect(
  markdown: string
): Effect.Effect<string | undefined> {
  return Effect.sync(() => {
    const fm = parseVaultFrontmatter(markdown);
    const t = fm.type;
    if (typeof t === "string") {
      const trimmed = t.trim();
      return trimmed || undefined;
    }
    if (typeof t === "number" && Number.isFinite(t)) return String(t);
    return undefined;
  });
}

/** True when the vault-relative path is under a policy prefix or basename. */
export function isPolicyProtectedVaultPathEffect(
  path: string,
  opts?: PolicyPathOptions
): Effect.Effect<PolicyPathCheck> {
  return Effect.sync(() => {
    // Check the raw caller path first so `..` is refused even when normalize
    // yields no candidates (CC3 fail-closed).
    const raw = matchPolicyPath(path);
    if (raw.protected) return raw;
    for (const candidate of collectPolicyPathCandidates(path, opts?.vaultRoot)) {
      if (candidate === normalizeVaultRelForPolicy(path)) continue; // already checked
      const check = matchPolicyPath(candidate);
      if (check.protected) return check;
    }
    return { protected: false };
  });
}

/** Promise façade. */
export async function isPolicyProtectedVaultPath(
  path: string,
  opts?: PolicyPathOptions
): Promise<PolicyPathCheck> {
  return Effect.runPromise(isPolicyProtectedVaultPathEffect(path, opts));
}

/** True when OKF type marks the note as policy-feeding (CC3 spelling-normalized). */
export function isPolicyProtectedOkfTypeEffect(
  type: string | undefined
): Effect.Effect<PolicyPathCheck> {
  return Effect.sync(() => {
    if (type == null || !type.trim()) return { protected: false };
    const t = normalizeOkfTypeForPolicy(type);
    if (!t) return { protected: false };
    if (POLICY_PROTECTED_OKF_TYPES_NORMALIZED.has(t)) {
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
  readonly vaultRoot?: string;
}): Effect.Effect<PolicyPathCheck> {
  return Effect.gen(function* () {
    const byPath = yield* isPolicyProtectedVaultPathEffect(input.path, {
      vaultRoot: input.vaultRoot,
    });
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
  readonly vaultRoot?: string;
}): Effect.Effect<PolicyPathCheck> {
  return Effect.gen(function* () {
    const byPath = yield* isPolicyProtectedVaultPathEffect(input.path, {
      vaultRoot: input.vaultRoot,
    });
    if (byPath.protected) return byPath;
    if (input.content == null) return { protected: false };

    const typeKeyCount = yield* countTopLevelFrontmatterTypeKeysEffect(input.content);
    if (typeKeyCount > 1) {
      return {
        protected: true,
        reason: "duplicate_type_key" as const,
        detail: `Refusing write with ${typeKeyCount} top-level type: keys in frontmatter (C19)`,
      };
    }

    const okfType = yield* extractOkfTypeFromMarkdownEffect(input.content);
    return yield* isPolicyProtectedOkfTypeEffect(okfType);
  });
}

/** Promise façade. */
export async function assertVaultWriteAllowed(input: {
  readonly path: string;
  readonly content?: string;
  readonly vaultRoot?: string;
}): Promise<PolicyPathCheck> {
  return Effect.runPromise(assertVaultWriteAllowedEffect(input));
}

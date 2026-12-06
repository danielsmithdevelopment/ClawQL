/**
 * Vault paths / note types that feed gateway policy (C19).
 * `memory_edit` refuses these — agents can't rewrite the rules.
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

function normalizeVaultRel(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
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
          detail: `Refusing edit under policy path prefix ${prefix}`,
        };
      }
    }
    const base = rel.split("/").pop() ?? "";
    const stem = base.replace(/\.(md|cqk)$/i, "");
    if (POLICY_PROTECTED_BASENAME_RE.test(stem)) {
      return {
        protected: true,
        reason: "policy_basename" as const,
        detail: `Refusing edit of policy basename ${stem}`,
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
        detail: `Refusing edit of policy OKF type ${t}`,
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

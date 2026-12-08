/**
 * Re-export C19 policy denylist from the shared vault module.
 * Prefer importing from `../vault/policy-protected-paths.js` for write-path code.
 */

export {
  POLICY_PROTECTED_BASENAME_RE,
  POLICY_PROTECTED_OKF_TYPES,
  POLICY_PROTECTED_VAULT_PREFIXES,
  PolicyVaultWriteRefusedError,
  assertEditableVaultNoteEffect,
  assertVaultWriteAllowed,
  assertVaultWriteAllowedEffect,
  POLICY_PROTECTED_OKF_TYPES_NORMALIZED,
  collectPolicyPathCandidates,
  countTopLevelFrontmatterTypeKeysEffect,
  extractOkfTypeFromMarkdownEffect,
  isPolicyProtectedOkfTypeEffect,
  isPolicyProtectedVaultPath,
  isPolicyProtectedVaultPathEffect,
  normalizeOkfTypeForPolicy,
  normalizeVaultRelForPolicy,
  vaultRelHasDotDot,
  type PolicyPathCheck,
  type PolicyPathOptions,
  type PolicyPathRefuseReason,
} from "../vault/policy-protected-paths.js";

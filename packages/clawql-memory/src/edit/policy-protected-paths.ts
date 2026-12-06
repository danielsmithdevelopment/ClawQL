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
  countTopLevelFrontmatterTypeKeysEffect,
  extractOkfTypeFromMarkdownEffect,
  isPolicyProtectedOkfTypeEffect,
  isPolicyProtectedVaultPath,
  isPolicyProtectedVaultPathEffect,
  type PolicyPathCheck,
  type PolicyPathRefuseReason,
} from "../vault/policy-protected-paths.js";

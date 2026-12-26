export {
  MEMORY_EDIT_WORM_TEXT_CAP,
  hashWormText,
  hashWormTextEffect,
  capWormText,
  capWormTextEffect,
  type WormTextDigest,
} from "./diff-cap.js";
export {
  resolveMemoryEditFormat,
  resolveMemoryEditFormatEffect,
  type ClientInfoLike,
  type MemoryEditFormat,
} from "./edit-format.js";
export {
  CLAWQL_TAINTED_TAG,
  isUntrustedIfcLabelEffect,
  readIfcLabelsFromMarkdown,
  readIfcLabelsFromMarkdownEffect,
  mergeTagsOnMarkdown,
  replaceIfcLabelsOnMarkdown,
  stampIfcLabelsOnMarkdown,
  stampIfcLabelsOnMarkdownEffect,
} from "./ifc-note-labels.js";
export {
  executeMemoryEditEffect,
  mergeMemoryEditSourceLabels,
  resolveGatewayMemorySessionKey,
  runMemoryEdit,
  type MemoryEditInput,
  type MemoryEditResult,
} from "./memory-edit.js";
export {
  POLICY_PROTECTED_BASENAME_RE,
  POLICY_PROTECTED_OKF_TYPES,
  POLICY_PROTECTED_OKF_TYPES_NORMALIZED,
  POLICY_PROTECTED_VAULT_PREFIXES,
  PolicyVaultWriteRefusedError,
  assertEditableVaultNoteEffect,
  assertVaultWriteAllowed,
  assertVaultWriteAllowedEffect,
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
} from "./policy-protected-paths.js";
export {
  applyExactStringReplace,
  applyExactStringReplaceEffect,
  countExactOccurrencesEffect,
  type StringReplaceErrorCode,
  type StringReplaceResult,
} from "./string-replace.js";

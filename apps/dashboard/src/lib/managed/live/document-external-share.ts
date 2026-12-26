/**
 * Redact document text before it leaves the org via guest links or phone alerts.
 */
import {
  decideReleaseForText,
  LOCAL_ONLY_DOCUMENT_POLICY,
  type DocumentDataPolicy,
} from "clawql-core/data-policy";

export const LOCAL_ONLY_EXTERNAL_SHARE_OMISSION = "[local-only document text omitted]";

export function redactTextForExternalShare(
  text: string,
  policy: DocumentDataPolicy = LOCAL_ONLY_DOCUMENT_POLICY,
  threadLocalOnly = false
): string {
  if (threadLocalOnly) {
    return LOCAL_ONLY_EXTERNAL_SHARE_OMISSION;
  }
  if (
    !decideReleaseForText({
      text,
      policy,
      destination: { kind: "third-party", provider: null },
    }).release
  ) {
    return LOCAL_ONLY_EXTERNAL_SHARE_OMISSION;
  }
  return text;
}
import {
  addedSourceAuthHeaders,
  headersWithoutGoogleLookalike,
  type AddedSourceAuth,
} from "clawql-auth/provider";
import type { Operation } from "../spec/operation-types.js";

/**
 * Credentials for one operation. `destination` is the address the request goes to: a name that
 * only looks like a Google API gets no Google token unless the address is Google's.
 */
export function operationAuthHeaders(
  op: Pick<Operation, "specLabel" | "customSource" | "sharesNameWithProvider">,
  destination: string
): AddedSourceAuth {
  if (op.customSource) {
    return addedSourceAuthHeaders({
      id: op.specLabel ?? "",
      sharesNameWithProvider: op.sharesNameWithProvider === true,
    });
  }
  return { ok: true, headers: headersWithoutGoogleLookalike(op.specLabel, destination) };
}

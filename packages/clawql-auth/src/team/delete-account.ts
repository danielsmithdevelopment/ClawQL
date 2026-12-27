/**
 * Account deletion / offboard gated by RecentSignIn (gdp-ts).
 */

import { Effect } from "effect";
import {
  COMPANY_DATA_REGISTRY_VERSION,
  assertRegisteredCompanyDataStoreIds,
  getRegistryCoverageForMemberRemoval,
} from "clawql-core";
import type { Named, UserId } from "clawql-gdp";

import type { AuthEventSink } from "../audit/auth-events.js";
import { ApiKeyStoreError, type IssuedApiKeyStore } from "../api-keys/store.js";
import type { RecentSignIn } from "../proofs/recent-sign-in.js";
import type { SecretStore } from "../stores/types.js";
import {
  offboardSubjectEffect,
  type OffboardSubjectInput,
  type OffboardSubjectResult,
} from "./offboard.js";

export type DeleteAccountInput = OffboardSubjectInput;

export const getMemberRemovalRegistryCoverage = getRegistryCoverageForMemberRemoval;

/**
 * Sensitive: revokes credentials for a subject. Demands RecentSignIn about the
 * exact named user (gdp-ts). `user.value` must equal `input.subjectId`.
 */
export function deleteAccountEffect<U>(
  user: Named<U, UserId>,
  _proof: RecentSignIn<U>,
  apiKeys: IssuedApiKeyStore,
  input: DeleteAccountInput,
  options: {
    secretStore?: SecretStore;
    eventSink?: AuthEventSink;
  } = {}
): Effect.Effect<OffboardSubjectResult, ApiKeyStoreError> {
  return Effect.gen(function* () {
    if (user.value !== input.subjectId.trim()) {
      return yield* Effect.fail(
        new ApiKeyStoreError({
          reason: "Named user does not match deleteAccount subjectId",
        })
      );
    }
    const result = yield* offboardSubjectEffect(apiKeys, input, options);
    const verifiedIds = assertRegisteredCompanyDataStoreIds(result.executedRegistryStoreIds);
    return {
      ...result,
      registryVersion: COMPANY_DATA_REGISTRY_VERSION,
      executedRegistryStoreIds: verifiedIds,
    };
  });
}

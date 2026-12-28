import {
  accountDeletionJobStoreLiveLayer,
  AccountDeletionJobStoreService,
  getOrg,
} from "clawql-payments";
import { Effect } from "effect";

/**
 * True when the org's deletion has finished. While a deletion is unfinished this is false, so an
 * admin can still open Settings and finish it.
 */
export async function isDeletedOrg(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (await getOrg(orgId, env)) return false;
  return Effect.runPromise(
    Effect.gen(function* () {
      const jobs = yield* AccountDeletionJobStoreService;
      return yield* jobs.wasOrgDeleted(orgId);
    }).pipe(Effect.provide(accountDeletionJobStoreLiveLayer(env)))
  );
}

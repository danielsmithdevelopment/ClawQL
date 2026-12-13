/**
 * Shared org-id sanitization for path construction under `$CLAWQL_HOME`.
 * Rejects empty ids and path-traversal / separator characters before any wipe
 * or org-scoped join.
 */
import { Data, Effect } from "effect";
import { join, resolve, sep } from "node:path";

export class OrgIdPathError extends Data.TaggedError("OrgIdPathError")<{
  readonly reason: "org_required" | "org_invalid" | "path_escape";
  readonly detail?: string;
}> {}

/** Reject empty ids and path-traversal / separator characters. */
export const sanitizeOrgIdEffect = (
  orgId: string | null | undefined
): Effect.Effect<string, OrgIdPathError> =>
  Effect.sync(() => (orgId ?? "").trim()).pipe(
    Effect.flatMap((id) => {
      if (!id) {
        return Effect.fail(
          new OrgIdPathError({
            reason: "org_required",
            detail: "orgId is required",
          })
        );
      }
      if (
        id === "." ||
        id.startsWith(".") ||
        id.includes("..") ||
        id.includes("/") ||
        id.includes("\\") ||
        id.includes("\0")
      ) {
        return Effect.fail(
          new OrgIdPathError({
            reason: "org_invalid",
            detail: "orgId must not contain path separators, .., or leading dots",
          })
        );
      }
      return Effect.succeed(id);
    })
  );

/**
 * Resolve `$CLAWQL_HOME/orgs/<orgId>` after sanitizing the id, and confirm the
 * final absolute path is strictly inside `$CLAWQL_HOME/orgs/` (no escape).
 */
export const resolveContainedOrgHomeEffect = (input: {
  readonly home: string;
  readonly orgId: string | null | undefined;
}): Effect.Effect<string, OrgIdPathError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeOrgIdEffect(input.orgId);
    const homeAbs = resolve(input.home);
    const orgsRoot = resolve(homeAbs, "orgs");
    const candidate = resolve(orgsRoot, orgId);
    const prefix = orgsRoot.endsWith(sep) ? orgsRoot : `${orgsRoot}${sep}`;
    if (candidate !== orgsRoot && !candidate.startsWith(prefix)) {
      return yield* Effect.fail(
        new OrgIdPathError({
          reason: "path_escape",
          detail: "resolved org path escaped CLAWQL_HOME/orgs/",
        })
      );
    }
    if (candidate === orgsRoot) {
      return yield* Effect.fail(
        new OrgIdPathError({
          reason: "path_escape",
          detail: "org path must be a child of CLAWQL_HOME/orgs/",
        })
      );
    }
    return candidate;
  });

/**
 * Resolve a path under `$CLAWQL_HOME/<…>/orgs/<orgId>` (agents/network registries)
 * with the same sanitize + containment checks.
 */
export const resolveContainedOrgSubpathEffect = (input: {
  readonly home: string;
  readonly orgId: string | null | undefined;
  readonly segmentsBeforeOrgs: readonly string[];
}): Effect.Effect<string, OrgIdPathError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeOrgIdEffect(input.orgId);
    const homeAbs = resolve(input.home);
    const orgsRoot = resolve(homeAbs, ...input.segmentsBeforeOrgs, "orgs");
    const candidate = resolve(orgsRoot, orgId);
    const prefix = orgsRoot.endsWith(sep) ? orgsRoot : `${orgsRoot}${sep}`;
    if (candidate !== orgsRoot && !candidate.startsWith(prefix)) {
      return yield* Effect.fail(
        new OrgIdPathError({
          reason: "path_escape",
          detail: `resolved org path escaped ${join(...input.segmentsBeforeOrgs, "orgs")}/`,
        })
      );
    }
    if (candidate === orgsRoot) {
      return yield* Effect.fail(
        new OrgIdPathError({
          reason: "path_escape",
          detail: "org path must be a child of the registry orgs/ root",
        })
      );
    }
    return candidate;
  });

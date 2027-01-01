/**
 * Record a person's organization on their Supabase account (`app_metadata`, writable only
 * with the service role). The console reads the organization from there at sign-in and
 * refuses anyone without one.
 */

import { Effect } from "effect";
import { loadSupabaseConfigEffect } from "../config/supabase-config.js";
import { SupabaseAuthError } from "./supabase-auth-service.js";

export type BindSupabaseOrgMembershipInput = {
  readonly supabaseUserId: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly role: string;
  readonly planLabel: string;
  /** Leave a person who already belongs to an organization where they are. */
  readonly onlyWhenUnbound?: boolean;
};

export type BindSupabaseOrgMembershipResult =
  "bound" | "already_bound" | "not_configured" | "no_such_user";

export const bindSupabaseOrgMembershipEffect = (
  input: BindSupabaseOrgMembershipInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<BindSupabaseOrgMembershipResult, SupabaseAuthError> =>
  Effect.gen(function* () {
    const config = yield* loadSupabaseConfigEffect(env);
    const { url, serviceRoleKey } = config;
    if (!url || !serviceRoleKey) return "not_configured";

    const userUrl = `${url.replace(/\/$/, "")}/auth/v1/admin/users/${encodeURIComponent(input.supabaseUserId.trim())}`;
    const call = (init: { readonly method: "GET" | "PUT"; readonly body?: string }) =>
      Effect.tryPromise({
        try: async () => {
          const res = await fetch(userUrl, {
            ...init,
            headers: {
              apikey: serviceRoleKey,
              Authorization: `Bearer ${serviceRoleKey}`,
              "Content-Type": "application/json",
            },
          });
          return { status: res.status, ok: res.ok, text: await res.text() };
        },
        catch: (cause) =>
          new SupabaseAuthError({ reason: "Supabase Auth admin user network error", cause }),
      }).pipe(
        Effect.flatMap((res) =>
          res.ok || res.status === 404
            ? Effect.succeed(res)
            : Effect.fail(
                new SupabaseAuthError({
                  reason: `Supabase Auth admin user HTTP ${res.status}: ${res.text.slice(0, 200)}`,
                })
              )
        )
      );

    if (input.onlyWhenUnbound) {
      const current = yield* call({ method: "GET" });
      if (current.status === 404) return "no_such_user";
      const user = yield* Effect.try({
        try: () => JSON.parse(current.text) as { app_metadata?: { org_id?: string | null } },
        catch: (cause) =>
          new SupabaseAuthError({ reason: "Supabase Auth admin user is not JSON", cause }),
      });
      if (user.app_metadata?.org_id?.trim()) return "already_bound";
    }

    const saved = yield* call({
      method: "PUT",
      body: JSON.stringify({
        app_metadata: {
          org_id: input.orgId,
          org_name: input.orgName,
          role: input.role,
          plan: input.planLabel,
          plan_label: input.planLabel,
        },
      }),
    });
    return saved.status === 404 ? "no_such_user" : "bound";
  });

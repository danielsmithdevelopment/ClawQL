/**
 * Pure AA1 mapping: role / org / plan from Supabase `app_metadata` only.
 * Display name may come from user-editable `user_metadata`.
 */

export type SupabaseUserBody = {
  readonly id?: string;
  readonly email?: string;
  readonly email_confirmed_at?: string | null;
  readonly confirmed_at?: string | null;
  readonly email_verified?: boolean;
  readonly app_metadata?: {
    readonly org_id?: string;
    readonly org_name?: string;
    readonly role?: string;
    readonly plan?: string;
    readonly plan_label?: string;
  };
  readonly user_metadata?: {
    readonly full_name?: string;
    readonly name?: string;
    readonly org_id?: string;
    readonly org_name?: string;
    readonly role?: string;
    readonly plan?: string;
    readonly plan_label?: string;
  };
};

export type SupabaseUserClaims = {
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string;
  readonly role: string;
  readonly orgId: string | undefined;
  readonly orgName: string;
  readonly planLabel: string;
};

/**
 * Map a Supabase `/auth/v1/user` JSON body to session claims (AA1).
 * Returns `null` when `id` is missing.
 */
export function claimsFromSupabaseUserBody(body: SupabaseUserBody): SupabaseUserClaims | null {
  const userId = body.id?.trim();
  if (!userId) return null;
  const email = body.email?.trim().toLowerCase() || "unknown@example.com";
  // Display name may come from user_metadata (user-editable). Role and org MUST
  // come only from app_metadata (service-role writable) — never user_metadata
  // (audit AA1: users can forge role/org via updateUser).
  const app = body.app_metadata ?? {};
  const displayName =
    body.user_metadata?.full_name?.trim() ||
    body.user_metadata?.name?.trim() ||
    email.split("@")[0] ||
    "User";
  const role = app.role?.trim() || "Member";
  const orgId = app.org_id?.trim() || undefined;
  const orgName = app.org_name?.trim() || "Your organization";
  const planLabel = app.plan_label?.trim() || app.plan?.trim() || "Team plan";
  const emailVerified =
    body.email_verified === true ||
    Boolean(body.email_confirmed_at?.trim()) ||
    Boolean(body.confirmed_at?.trim());
  return { userId, email, emailVerified, displayName, role, orgId, orgName, planLabel };
}

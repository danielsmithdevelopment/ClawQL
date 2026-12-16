import { describe, expect, it } from "vitest";

import { claimsFromSupabaseUserBody } from "./supabase-user-claims";

describe("claimsFromSupabaseUserBody", () => {
  it("marks the email verified only from provider confirmation fields", () => {
    const unverified = claimsFromSupabaseUserBody({
      id: "user_1",
      email: "a@example.com",
    });
    expect(unverified?.emailVerified).toBe(false);

    const confirmed = claimsFromSupabaseUserBody({
      id: "user_1",
      email: "a@example.com",
      email_confirmed_at: "2026-12-16T00:00:00Z",
    });
    expect(confirmed?.emailVerified).toBe(true);
  });
});

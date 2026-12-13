import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  migrateAccountDeletionStepState,
  migrateAccountDeletionStepStateEffect,
} from "./account-deletion-job-store.js";

describe("migrateAccountDeletionStepState", () => {
  it("maps legacy vaultNotesErased to orgHomesErased once", () => {
    const migrated = migrateAccountDeletionStepState({
      status: "completed",
      vaultNotesErased: 2,
      completedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(migrated).toEqual({
      status: "completed",
      orgHomesErased: 2,
      completedAt: "2026-01-01T00:00:00.000Z",
    });
    expect("vaultNotesErased" in migrated).toBe(false);
  });

  it("prefers orgHomesErased when both fields are present", () => {
    const migrated = migrateAccountDeletionStepState({
      status: "completed",
      orgHomesErased: 3,
      vaultNotesErased: 1,
    });
    expect(migrated.orgHomesErased).toBe(3);
    expect("vaultNotesErased" in migrated).toBe(false);
  });

  it("Effect wrapper returns the same shape", async () => {
    const migrated = await Effect.runPromise(
      migrateAccountDeletionStepStateEffect({
        status: "skipped",
        vaultNotesErased: 0,
      })
    );
    expect(migrated).toEqual({ status: "skipped", orgHomesErased: 0 });
  });
});

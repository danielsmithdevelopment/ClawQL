import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  AUDIT_EXPORT_COMING_SOON_CODE,
  AUDIT_EXPORT_COMING_SOON_DETAIL,
  AUDIT_EXPORT_DISABLED_REASON,
  AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS,
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_MAX_ENTRIES,
  AuditExportError,
  refuseAuditExportEffect,
} from "./audit-export";

describe("audit-export coming soon", () => {
  it("documents the same 5-minute fresh sign-in window as org export", () => {
    expect(AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS).toBe(300);
  });

  it("documents planned size caps", () => {
    expect(AUDIT_EXPORT_MAX_ENTRIES).toBe(50_000);
    expect(AUDIT_EXPORT_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it("uses honest customer copy without engineering jargon", () => {
    expect(AUDIT_EXPORT_DISABLED_REASON.toLowerCase()).not.toMatch(/coming soon/);
    expect(AUDIT_EXPORT_DISABLED_REASON.toLowerCase()).not.toMatch(/\bwired\b|bff|go-live|harness/);
    expect(AUDIT_EXPORT_COMING_SOON_DETAIL.toLowerCase()).not.toMatch(/\bwired\b|bff|go-live/);
    expect(AUDIT_EXPORT_COMING_SOON_DETAIL.toLowerCase()).not.toMatch(/coming soon/);
    expect(AUDIT_EXPORT_COMING_SOON_DETAIL).toMatch(/hash and previous hash/i);
  });

  it("refuseAuditExportEffect always fails closed with 501 coming_soon", async () => {
    const err = await Effect.runPromise(refuseAuditExportEffect().pipe(Effect.flip));
    expect(err).toBeInstanceOf(AuditExportError);
    expect(err.status).toBe(501);
    expect(err.code).toBe(AUDIT_EXPORT_COMING_SOON_CODE);
    expect(err.message).toBe(AUDIT_EXPORT_COMING_SOON_DETAIL);
  });
});

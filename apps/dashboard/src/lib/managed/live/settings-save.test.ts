import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  damageState,
  isStatePrivate,
  readState,
  stateRevision,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import type { ManagedSession } from "@/lib/managed/session";

import {
  loadStoredSettingsEffect,
  resolveSettingsPathEffect,
  saveManagedSettingsEffect,
} from "./settings-save";

function testSession(orgId: string): ManagedSession {
  return {
    mode: "mock",
    userId: "tester",
    email: "tester@example.com",
    displayName: "Tester",
    role: "Org admin",
    initials: "TE",
    orgId,
    orgName: "Settings Org",
    planLabel: "Developer",
  };
}

describe("managed settings-save atomic / fail-closed", () => {
  it("writes settings.json atomically with mode 0o600", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-settings-atomic-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_settings_atomic");

    await Effect.runPromise(
      saveManagedSettingsEffect({
        session,
        patch: {
          name: "Atomic Org",
          timeZone: "UTC",
          securityContact: "sec@example.com",
        },
        env,
      })
    );

    const path = await Effect.runPromise(resolveSettingsPathEffect({ orgId: session.orgId, env }));
    expect(await isStatePrivate(path, env)).toBe(true);
    const raw = await readState<{ name: string }>(path, env);
    expect(raw.name).toBe("Atomic Org");
    const saved = await Effect.runPromise(
      saveManagedSettingsEffect({
        session,
        patch: { name: "Atomic Org" },
        env: { ...env, NEXT_PUBLIC_CLAWQL_GATEWAY_URL: "http://127.0.0.1:18080" },
      })
    );
    expect(saved.org.consoleAddress).toBe("127.0.0.1:18080");
    expect(saved.org.consoleAddress).not.toMatch(/acme/i);
  });

  it("fails closed on corrupt settings.json for load and save", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-settings-corrupt-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_settings_corrupt");
    const path = await Effect.runPromise(resolveSettingsPathEffect({ orgId: session.orgId, env }));
    mkdirSync(dirname(path), { recursive: true });
    await damageState(path, env, "not-json");
    const damaged = await stateRevision(path, env);

    await expect(
      Effect.runPromise(loadStoredSettingsEffect({ orgId: session.orgId, env }))
    ).rejects.toThrow(/corrupt JSON|Unexpected|JSON/i);

    await expect(
      Effect.runPromise(
        saveManagedSettingsEffect({
          session,
          patch: { name: "Should Not Write" },
          env,
        })
      )
    ).rejects.toThrow(/corrupt JSON|Unexpected|JSON/i);

    expect(await stateRevision(path, env)).toBe(damaged);
  });
});

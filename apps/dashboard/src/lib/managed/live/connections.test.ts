import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { seedState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { listManagedConnectionsEffect, mapCustomSourceToConnection } from "./connections";

describe("managed connections live layer", () => {
  it("maps custom sources into connection rows", () => {
    const row = mapCustomSourceToConnection({
      id: "github",
      name: "GitHub",
      kind: "openapi",
      addedAt: new Date().toISOString(),
      url: "https://api.github.com/openapi.json",
      trusted: true,
    });
    expect(row).toMatchObject({
      id: "github",
      name: "GitHub",
      status: "connected",
      statusLabel: "Connected",
    });
    expect(row.summary).toContain("openapi");
    // Nothing counts operations per policy yet, so the page must not claim numbers.
    expect(row.ops).toBeUndefined();
  });

  it("lists live connections from a temp sources.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-conn-"));
    writeFileSync(
      join(dir, "sources.json"),
      `${JSON.stringify(
        {
          version: 1,
          sources: [
            {
              id: "acme-crm",
              name: "Acme CRM",
              kind: "openapi",
              addedAt: "2026-10-01T00:00:00.000Z",
              url: "https://crm.example/openapi.json",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const listed = await Effect.runPromise(
      listManagedConnectionsEffect({
        env: {
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_HOME: dir,
        },
      }),
    );
    expect(listed.source).toBe("live");
    expect(listed.connections.map((c) => c.id)).toContain("acme-crm");
  });

  it("keeps agent-proposed pending sources in the list alongside registry providers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-conn-pending-"));
    writeFileSync(join(dir, "sources.json"), `${JSON.stringify({ version: 1, sources: [] })}\n`);
    const pendingDir = join(dir, "pending-sources");
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(
      join(pendingDir, "psp_agent001.json"),
      `${JSON.stringify({
        version: 2,
        proposalId: "psp_agent001",
        status: "pending",
        proposedBy: "agent:agent-x",
        approvedBy: null,
        createdAt: "2026-10-01T00:00:00.000Z",
        expiresAt: "2099-10-01T00:00:00.000Z",
        decidedAt: null,
        riskSummary: { allow: 1, mandate: 0, block: 0, total: 1 },
        sampleOperations: [],
        entry: {
          id: "linear-custom",
          name: "Linear custom",
          kind: "graphql",
          addedAt: "2026-10-01T00:00:00.000Z",
          graphqlEndpoint: "https://api.linear.app/graphql",
        },
      })}\n`,
    );
    mkdirSync(join(dir, "Connections"), { recursive: true });
    await seedState(
      join(dir, "Connections", "registry.json"),
      { version: 1, providers: ["github"] },
      { CLAWQL_HOME: dir }
    );

    const listed = await Effect.runPromise(
      listManagedConnectionsEffect({
        orgId: "org_pending_test",
        env: {
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_HOME: dir,
          CLAWQL_MANAGED_MULTI_TENANT: "0",
        },
      }),
    );
    const ids = listed.connections.map((c) => c.id);
    expect(ids).toContain("linear-custom");
    expect(ids).toContain("github");
    expect(listed.connections.find((c) => c.id === "linear-custom")?.status).toBe(
      "waiting-review",
    );
  });
});

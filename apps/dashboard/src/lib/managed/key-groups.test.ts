import { describe, expect, it } from "vitest";

import { buildKeyGroupMatrix } from "./key-groups";

describe("buildKeyGroupMatrix", () => {
  it("returns empty columns for a new org with no keys", () => {
    const result = buildKeyGroupMatrix({ keys: [], connections: [] });
    expect(result.columns).toEqual([]);
    expect(result.matrix).toEqual([]);
  });

  it("derives columns from key groups and reaches from connections", () => {
    const result = buildKeyGroupMatrix({
      keys: [
        {
          id: "k1",
          name: "ops",
          expiresLabel: "No expiry",
          keyGroup: "Operations",
          canUse: "Tools, execute, Memory",
          dailyCap: "—",
        },
        {
          id: "k2",
          name: "ops-2",
          expiresLabel: "No expiry",
          keyGroup: "Operations",
          canUse: "Tools",
          dailyCap: "—",
        },
      ],
      connections: [
        {
          id: "github",
          name: "GitHub",
          summary: "connected",
          lastUsed: "today",
          status: "connected",
          statusLabel: "Connected",
          detailTitle: "GitHub",
          detailSubtitle: "REST",
          accounts: [],
          ops: { readsAllowed: 1, writesMandate: 0, deletesBlocked: 0 },
          usedBy: [],
        },
      ],
    });
    expect(result.columns).toEqual([{ id: "operations", name: "Operations", keys: 2 }]);
    expect(result.matrix[0]?.reaches).toBe("GitHub");
    expect(result.matrix[0]?.cells[0]?.kind).toBe("read-write");
  });
});

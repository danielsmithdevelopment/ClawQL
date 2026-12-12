import type { ApiKeyItem, ConnectionItem } from "@/lib/managed/fixtures";
import type { KeyGroupPerm } from "@/lib/managed/fixtures-ops";

export type KeyGroupColumn = {
  readonly id: string;
  readonly name: string;
  readonly keys: number;
};

export type KeyGroupMatrixRow = {
  readonly reaches: string;
  readonly cells: readonly { readonly kind: KeyGroupPerm; readonly label: string }[];
};

function slug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "default";
}

function cellForScope(canUse: string): { readonly kind: KeyGroupPerm; readonly label: string } {
  const s = canUse.toLowerCase();
  if (!s || s === "nothing selected" || s === "—") {
    return { kind: "none", label: "None" };
  }
  if (s.includes("write") || s.includes("execute")) {
    return { kind: "read-write", label: "Read and write" };
  }
  if (s.includes("memory") || s.includes("search") || s.includes("read") || s.includes("tools")) {
    return { kind: "read", label: "Read" };
  }
  return { kind: "read", label: canUse };
}

/**
 * Build key-group columns + reaches matrix from the org's real keys and connections.
 * Empty org → empty columns/matrix (never Engineering/Operations Acme fixtures).
 */
export function buildKeyGroupMatrix(input: {
  readonly keys: readonly ApiKeyItem[];
  readonly connections: readonly ConnectionItem[];
}): {
  readonly columns: readonly KeyGroupColumn[];
  readonly matrix: readonly KeyGroupMatrixRow[];
} {
  const byGroup = new Map<string, { name: string; keys: ApiKeyItem[] }>();
  for (const key of input.keys) {
    const name = key.keyGroup?.trim() || "Default";
    const id = slug(name);
    const existing = byGroup.get(id);
    if (existing) existing.keys.push(key);
    else byGroup.set(id, { name, keys: [key] });
  }

  const columns: KeyGroupColumn[] = [...byGroup.entries()].map(([id, g]) => ({
    id,
    name: g.name,
    keys: g.keys.length,
  }));

  if (columns.length === 0) {
    return { columns: [], matrix: [] };
  }

  const reaches =
    input.connections.length > 0
      ? input.connections.map((c) => c.name)
      : ["Memory", "Tools"];

  const matrix: KeyGroupMatrixRow[] = reaches.map((name) => ({
    reaches: name,
    cells: columns.map((col) => {
      const group = byGroup.get(col.id);
      const sample = group?.keys[0];
      if (!sample) return { kind: "none" as const, label: "None" };
      if (name === "Memory" && !/memory/i.test(sample.canUse)) {
        return { kind: "none" as const, label: "None" };
      }
      return cellForScope(sample.canUse);
    }),
  }));

  return { columns, matrix };
}

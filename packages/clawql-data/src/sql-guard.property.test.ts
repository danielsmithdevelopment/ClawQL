/**
 * P6 / 776c9220c — DuckDB sql-guard rejects host-file reads.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validateReadonlySelect } from "./sql-guard.js";

const FILE_FNS = [
  "read_csv",
  "read_csv_auto",
  "read_parquet",
  "read_json",
  "read_json_auto",
  "read_text",
  "read_blob",
  "glob",
] as const;

const HOSTILE_ARGS = [
  "'/etc/passwd'",
  "'../x'",
  "'../../etc/shadow'",
  "'file:///etc/passwd'",
  "'~/.ssh/id_rsa'",
  "'/**'",
  '"/etc/passwd"',
] as const;

describe("P6 sql-guard host-file refuse (776c9220c)", () => {
  it("file-reading SQL functions with outside paths are rejected", () => {
    fc.assert(
      fc.property(fc.constantFrom(...FILE_FNS), fc.constantFrom(...HOSTILE_ARGS), (fn, arg) => {
        const sql = `SELECT * FROM ${fn}(${arg})`;
        expect(() => validateReadonlySelect(sql)).toThrow(/host files|remote URLs/);
      }),
      { numRuns: 40 }
    );
  });

  it("FROM absolute / relative / URL table refs are rejected", () => {
    for (const sql of [
      "SELECT * FROM '/etc/passwd'",
      "SELECT * FROM '../x'",
      "SELECT * FROM './data.csv'",
      "SELECT * FROM 'https://example.com/x'",
      "SELECT * FROM 's3://bucket/k'",
    ]) {
      expect(() => validateReadonlySelect(sql)).toThrow(/host files|remote URLs/);
    }
  });

  it("plain SELECT still allowed", () => {
    expect(validateReadonlySelect("SELECT 1")).toBe("SELECT 1");
  });
});

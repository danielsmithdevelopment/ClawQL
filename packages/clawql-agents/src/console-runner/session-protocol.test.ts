import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CONFORMANCE_FIXTURES, assertConformanceFixtureRoundTrips } from "./conformance.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH,
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  buildConsoleRunnerSessionJsonSchemaDocument,
  decodeSessionEnvelopeSync,
} from "./session-protocol.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("console ↔ runner session protocol (D1)", () => {
  it(`is protocol version ${CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION}`, () => {
    expect(CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION).toBe(1);
  });

  it.each(CONFORMANCE_FIXTURES.map((f) => [f.name, f] as const))(
    "round-trips fixture: %s",
    (_name, fixture) => {
      expect(() => assertConformanceFixtureRoundTrips(fixture)).not.toThrow();
    }
  );

  it("rejects wrong protocol version", () => {
    expect(() =>
      decodeSessionEnvelopeSync({
        protocolVersion: 999,
        direction: "console_to_runner",
        sessionId: "x",
        seq: 1,
        at: "2026-12-18T00:00:00.000Z",
        event: { type: "session.cancel" },
      })
    ).toThrow();
  });

  it("rejects unknown event type", () => {
    expect(() =>
      decodeSessionEnvelopeSync({
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: "x",
        seq: 1,
        at: "2026-12-18T00:00:00.000Z",
        event: { type: "session.explode" },
      })
    ).toThrow();
  });

  it("checked-in JSON Schema matches Schema.toJsonSchemaDocument", () => {
    const generated = buildConsoleRunnerSessionJsonSchemaDocument();
    const onDisk = JSON.parse(
      readFileSync(join(packageRoot, CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH), "utf8")
    ) as unknown;
    expect(onDisk).toEqual(generated);
  });
});

/**
 * Console-side D1 conformance: the dashboard compiles and decodes against the
 * same clawql-agents session protocol schema the runner publishes.
 */
import {
  CONFORMANCE_FIXTURES,
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  assertConformanceFixtureRoundTrips,
  decodeSessionEnvelopeSync,
  type SessionEnvelope,
} from "clawql-agents";
import { describe, expect, it } from "vitest";

describe("Agent Chat console ↔ runner protocol (console conformance)", () => {
  it(`pins protocol version ${CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION}`, () => {
    expect(CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION).toBe(1);
  });

  it("SessionEnvelope is usable as a console compile-time type", () => {
    const sample: SessionEnvelope = CONFORMANCE_FIXTURES[0]!.envelope;
    expect(sample.protocolVersion).toBe(1);
  });

  it.each(CONFORMANCE_FIXTURES.map((f) => [f.name, f] as const))(
    "round-trips shared fixture: %s",
    (_name, fixture) => {
      expect(() => assertConformanceFixtureRoundTrips(fixture)).not.toThrow();
      const again = decodeSessionEnvelopeSync(fixture.envelope);
      expect(again.sessionId).toBe(fixture.envelope.sessionId);
    }
  );
});

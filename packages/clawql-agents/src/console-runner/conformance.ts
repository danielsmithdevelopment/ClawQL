/**
 * Shared conformance fixtures for the console ↔ runner session protocol.
 * Imported by clawql-agents tests and by the dashboard (console) suite so both
 * sides decode the same envelopes.
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  encodeSessionEnvelopeSync,
  type SessionEnvelope,
} from "./session-protocol.js";

export type ConformanceFixture = {
  readonly name: string;
  readonly envelope: SessionEnvelope;
};

export const CONFORMANCE_FIXTURES: readonly ConformanceFixture[] = [
  {
    name: "console session.start",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 1,
      at: "2026-12-18T00:00:00.000Z",
      event: {
        type: "session.start",
        orgId: "org_demo",
        // Label only. The runner derives the spawn cwd from the credential.
        workspaceRoot: "agent-workspaces/sess_demo",
        codingAgent: "cursor",
        modelId: "composer",
        hostPreference: "runner",
        modelSecretRefs: [
          {
            envKey: "OPENAI_API_KEY",
            ref: "clawql:org-vault:org_demo:openaiApiKey",
          },
        ],
      },
    },
  },
  {
    name: "runner session.started remote",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 2,
      at: "2026-12-18T00:00:01.000Z",
      event: {
        type: "session.started",
        hostLabel: "runner-host-1",
        workspaceRoot: "agent-workspaces/sess_demo",
        codingAgent: "cursor",
        runnerKind: "remote",
      },
    },
  },
  {
    name: "console session.prompt",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 3,
      at: "2026-12-18T00:00:02.000Z",
      event: {
        type: "session.prompt",
        text: "Ship the protocol boundary",
        queued: false,
      },
    },
  },
  {
    name: "runner activity with governance fields",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 4,
      at: "2026-12-18T00:00:03.000Z",
      event: {
        type: "activity.append",
        id: "act_1",
        kind: "tool",
        title: "Write file",
        detail: "packages/clawql-agents/src/console-runner/session-protocol.ts",
        policyDecision: { outcome: "allowed", ruleId: "default-allow" },
        taintLabels: null,
        wormEntryId: "worm_abc",
        checkpointRef: "ckpt_1",
      },
    },
  },
  {
    name: "runner permission.request",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 5,
      at: "2026-12-18T00:00:04.000Z",
      event: {
        type: "permission.request",
        permissionId: "perm_1",
        prompt: "Allow network egress?",
        argumentDigest: "sha256:deadbeef",
        wormEntryId: null,
      },
    },
  },
  {
    name: "console permission.decide with high-tier proof",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 6,
      at: "2026-12-18T00:00:05.000Z",
      event: {
        type: "permission.decide",
        permissionId: "perm_1",
        outcome: "allow-once",
        argumentDigest: "sha256:deadbeef",
        highTierProof: {
          kind: "passkey_challenge",
          challengeId: "chal_1",
          assertionId: "assert_1",
        },
      },
    },
  },
  {
    name: "runner session.status waiting_approval",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 7,
      at: "2026-12-18T00:00:06.000Z",
      event: {
        type: "session.status",
        status: "waiting_approval",
        reason: "Parked for operator",
      },
    },
  },
  {
    name: "console session.attach reconnect",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 8,
      at: "2026-12-18T00:00:07.000Z",
      event: {
        type: "session.attach",
        lastSeq: 7,
      },
    },
  },
  {
    name: "runner local_fallback started",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_local",
      seq: 1,
      at: "2026-12-18T00:00:08.000Z",
      event: {
        type: "session.started",
        hostLabel: "local-cli",
        workspaceRoot: "agent-workspaces/sess_local",
        codingAgent: "claude",
        runnerKind: "local_fallback",
      },
    },
  },
  {
    name: "runner session.error",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 9,
      at: "2026-12-18T00:00:09.000Z",
      event: {
        type: "session.error",
        code: "worktree_unconfirmed",
        message: "Workspace cannot be confirmed",
        retryable: false,
      },
    },
  },
];

/** Encode → JSON → decode must preserve the fixture envelope. */
export function assertConformanceFixtureRoundTrips(fixture: ConformanceFixture): void {
  const encoded = encodeSessionEnvelopeSync(fixture.envelope);
  const json = JSON.parse(JSON.stringify(encoded)) as unknown;
  const decoded = decodeSessionEnvelopeSync(json);
  if (JSON.stringify(decoded) !== JSON.stringify(fixture.envelope)) {
    throw new Error(`conformance round-trip mismatch: ${fixture.name}`);
  }
}

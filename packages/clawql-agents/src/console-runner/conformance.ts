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
  {
    name: "console control.invoke workspace.files.list",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 10,
      at: "2026-12-18T00:00:10.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_0123456789abcdef",
        ownerUserId: "user_owner",
        expiresAt: "2026-12-18T00:01:40.000Z",
        ttlRemainingMs: 90_000,
        command: { kind: "workspace.files.list", dir: "src", query: "app" },
      },
    },
  },
  {
    name: "console control.invoke workspace.file.read",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 11,
      at: "2026-12-18T00:00:11.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_1123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "workspace.file.read", path: "README.md" },
      },
    },
  },
  {
    name: "console control.invoke workspace.file.write",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 12,
      at: "2026-12-18T00:00:12.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_2123456789abcdef",
        ownerUserId: "user_owner",
        command: {
          kind: "workspace.file.write",
          path: "README.md",
          content: "updated\n",
          ifMatchContentHash: "a".repeat(64),
        },
      },
    },
  },
  {
    name: "runner control.result ok",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 13,
      at: "2026-12-18T00:00:13.000Z",
      event: {
        type: "control.result",
        requestId: "ctrl_0123456789abcdef",
        ok: true,
        error: null,
        payloadJson: JSON.stringify({
          dir: "src",
          query: "app",
          directories: [],
          paths: ["src/app.ts"],
          truncated: false,
          totalSeen: 1,
        }),
      },
    },
  },
  {
    name: "runner control.result error",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 14,
      at: "2026-12-18T00:00:14.000Z",
      event: {
        type: "control.result",
        requestId: "ctrl_2123456789abcdef",
        ok: false,
        error: "This file changed since it was opened. Reload and try again.",
        payloadJson: null,
      },
    },
  },
  {
    name: "console control.invoke git.accept_config",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 15,
      at: "2026-12-18T00:00:15.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_3123456789abcdef",
        ownerUserId: "user_owner",
        command: {
          kind: "git.accept_config",
          expectedConfigHash: "b".repeat(64),
        },
      },
    },
  },
  {
    name: "runner git.config_refused",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 16,
      at: "2026-12-18T00:00:16.000Z",
      event: {
        type: "git.config_refused",
        reason: "Refused git outside the sandbox: local git config changed (core.askpass).",
        pendingConfigHash: "b".repeat(64),
        changedSettings: [{ key: "core.askpass", before: null, after: "/tmp/askpass.sh" }],
      },
    },
  },
  {
    name: "runner git.config_cleared",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 17,
      at: "2026-12-18T00:00:17.000Z",
      event: {
        type: "git.config_cleared",
      },
    },
  },
  {
    name: "console control.invoke terminal.open",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 18,
      at: "2026-12-18T00:00:18.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_4123456789abcdef",
        ownerUserId: "user_owner",
        expiresAt: "2026-12-18T00:01:48.000Z",
        command: { kind: "terminal.open", cols: 100, rows: 30 },
      },
    },
  },
  {
    name: "console control.invoke terminal.input",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 19,
      at: "2026-12-18T00:00:19.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_5123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "terminal.input", data: "pwd\n" },
      },
    },
  },
  {
    name: "console control.invoke terminal.resize",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 20,
      at: "2026-12-18T00:00:20.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_6123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "terminal.resize", cols: 120, rows: 36 },
      },
    },
  },
  {
    name: "console control.invoke terminal.close",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 21,
      at: "2026-12-18T00:00:21.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_7123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "terminal.close", reason: "closed by user" },
      },
    },
  },
  {
    name: "runner terminal.output",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 22,
      at: "2026-12-18T00:00:22.000Z",
      event: {
        type: "terminal.output",
        ptyId: "pty_0123456789ab",
        data: "/worktree\r\n",
        seq: 1,
      },
    },
  },
  {
    name: "runner terminal.closed",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 23,
      at: "2026-12-18T00:00:23.000Z",
      event: {
        type: "terminal.closed",
        ptyId: "pty_0123456789ab",
        reason: "Terminal closed after 30 minutes of inactivity.",
        exitCode: null,
      },
    },
  },
  {
    name: "console control.invoke preview.status",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 24,
      at: "2026-12-18T00:00:24.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_8123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "preview.status", requestFrame: true },
      },
    },
  },
  {
    name: "console control.invoke preview.start",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 25,
      at: "2026-12-18T00:00:25.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_9123456789abcdef",
        ownerUserId: "user_owner",
        command: {
          kind: "preview.start",
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      },
    },
  },
  {
    name: "console control.invoke preview.dev_server.start",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 26,
      at: "2026-12-18T00:00:26.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_a123456789abcdef",
        ownerUserId: "user_owner",
        command: {
          kind: "preview.dev_server.start",
          command: "npm run dev",
          expectedCommandHash: "a".repeat(64),
        },
      },
    },
  },
  {
    name: "console control.invoke preview.navigate",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 27,
      at: "2026-12-18T00:00:27.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_b123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "preview.navigate", url: "http://127.0.0.1:4173/", port: 4173 },
      },
    },
  },
  {
    name: "console control.invoke preview.input",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 28,
      at: "2026-12-18T00:00:28.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_c123456789abcdef",
        ownerUserId: "user_owner",
        command: {
          kind: "preview.input",
          input: { kind: "click", x: 100, y: 200, frameWidth: 1280, frameHeight: 800 },
        },
      },
    },
  },
  {
    name: "console control.invoke preview.resize",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 29,
      at: "2026-12-18T00:00:29.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_d123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "preview.resize", width: 834, height: 1024 },
      },
    },
  },
  {
    name: "console control.invoke preview.capture",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 30,
      at: "2026-12-18T00:00:30.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_e123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "preview.capture", x: 50, y: 60, frameWidth: 1280, frameHeight: 800 },
      },
    },
  },
  {
    name: "console control.invoke preview.close",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "sess_demo",
      seq: 31,
      at: "2026-12-18T00:00:31.000Z",
      event: {
        type: "control.invoke",
        requestId: "ctrl_f123456789abcdef",
        ownerUserId: "user_owner",
        command: { kind: "preview.close", reason: "closed by user" },
      },
    },
  },
  {
    name: "runner preview.frame",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 32,
      at: "2026-12-18T00:00:32.000Z",
      event: {
        type: "preview.frame",
        previewId: "prv_0123456789ab",
        frameSeq: 1,
        mimeType: "image/jpeg",
        dataBase64: "/9j/4AAQSkZJRgABAQAAAQABAAD/",
        sha256: "c".repeat(64),
        width: 1280,
        height: 800,
        url: "http://127.0.0.1:4173/",
        title: "Preview",
      },
    },
  },
  {
    name: "runner preview.closed",
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: "sess_demo",
      seq: 33,
      at: "2026-12-18T00:00:33.000Z",
      event: {
        type: "preview.closed",
        previewId: "prv_0123456789ab",
        reason: "Preview closed after 30 minutes of inactivity.",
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

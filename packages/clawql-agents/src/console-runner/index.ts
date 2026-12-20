export {
  ActivityKindSchema,
  ChangeStatusSchema,
  CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH,
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  ConsoleRunnerSessionStatusSchema,
  ConsoleToRunnerEnvelopeSchema,
  ConsoleToRunnerEventSchema,
  HighTierProofSchema,
  MessageRoleSchema,
  ModelSecretRefSchema,
  PermissionOutcomeSchema,
  PolicyDecisionSchema,
  PolicyOutcomeSchema,
  RunnerKindSchema,
  RunnerToConsoleEnvelopeSchema,
  RunnerToConsoleEventSchema,
  SessionEnvelopeSchema,
  SessionMcpServerSchema,
  SessionRepositorySchema,
  buildConsoleRunnerSessionJsonSchemaDocument,
  decodeSessionEnvelopeEffect,
  decodeSessionEnvelopeSync,
  encodeSessionEnvelopeSync,
} from "./session-protocol.js";
export type {
  ActivityKind,
  ChangeStatus,
  ConsoleRunnerSessionStatus,
  ConsoleToRunnerEnvelope,
  ConsoleToRunnerEvent,
  DecodeSessionEnvelopeError,
  HighTierProof,
  MessageRole,
  ModelSecretRef,
  PermissionOutcome,
  PolicyDecision,
  PolicyOutcome,
  RunnerKind,
  RunnerToConsoleEnvelope,
  RunnerToConsoleEvent,
  SessionEnvelope,
  SessionMcpServer,
  SessionRepository,
} from "./session-protocol.js";

export { CONFORMANCE_FIXTURES, assertConformanceFixtureRoundTrips } from "./conformance.js";
export {
  assertConsoleRunnerBindAllowed,
  createConsoleRunnerServer,
  resolveConsoleRunnerBindHost,
} from "./http-server.js";
export type { ConsoleRunnerLaunch, ConsoleRunnerServerOptions } from "./http-server.js";
export {
  ConsoleRunnerPtyRegistry,
  assertPtyWorkspace,
  createConsoleRunnerPtyEffect,
} from "./pty.js";
export type { ConsoleRunnerPtySnapshot } from "./pty.js";
export type { ConformanceFixture } from "./conformance.js";

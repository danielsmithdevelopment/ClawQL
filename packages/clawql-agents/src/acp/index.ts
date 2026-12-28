export {
  buildNpmCacheDir,
  buildScratchHome,
  filterAcpChildEnv,
  filterBuildChildEnv,
  prepareBuildChildEnv,
} from "./child-env.js";
export { AcpError } from "./errors.js";
export { gatewayRefusalText } from "./gateway-refusal.js";
export {
  AgentClientProtocol,
  makeAgentClientProtocolDuplexLayer,
  makeAgentClientProtocolLayer,
  makeAcpTestPair,
} from "./client.js";
export type { AgentClientProtocolApi, AcpDuplexConfig } from "./client.js";
export { ACP_PROTOCOL_VERSION } from "./types.js";
export {
  ACP_AGENT_DEFAULT_MODEL,
  acpModelHonestyNote,
  applyAcpSessionModelEffect,
  modelConfigOptionId,
  modelFromAcpConfig,
  modelFromLegacyModels,
  reportedAcpModel,
  requestedAcpModelId,
  sessionOffersLegacyModels,
} from "./session-model.js";
export type { AcpModelApplyMethod, AcpModelApplyResult } from "./session-model.js";
export type {
  AcpClientCapabilities,
  AcpClientHandlers,
  AcpClientInfo,
  AcpContentBlock,
  AcpExtensionHandler,
  AcpIncomingNotification,
  AcpIncomingRequest,
  AcpInitializeResult,
  AcpMcpServerRef,
  AcpNewSessionResult,
  AcpPermissionHandler,
  AcpPermissionOutcome,
  AcpPromptResult,
  AcpSessionUpdate,
  AcpSetConfigOptionResult,
  AcpSetModelResult,
  AcpSpawnConfig,
  AcpTextBlock,
  AcpUpdateHandler,
} from "./types.js";

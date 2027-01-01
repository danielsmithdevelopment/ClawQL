/**
 * clawql-auth public API — Effect-first.
 *
 * Only Effect functions, Layers, services, typed errors, config/predicate helpers, and types are
 * exported. Sync throwing / Promise façades are intentionally not part of the package surface;
 * hosts run the Effect APIs with `Effect.runSync` / `Effect.runPromise` at their own boundary.
 */

export {
  GatewayAuthError,
  GATEWAY_AUTH_UNAVAILABLE_MESSAGE,
  isGatewayAuthUnavailable,
  resolveAuthMode,
  loadGatewayAuthConfig,
  defaultAdminAtrClaims,
  resolveAtrClaimsFromHeadersEffect,
  assertGatewayAuthEffect,
  type AuthMode,
  type AtrClaims,
  type ApiKeyClaimsResolver,
  type GatewayAuthConfig,
  type AuthHeaderSource,
} from "./gateway.js";
export * from "./gateway-service.js";
export {
  OidcAuthError,
  loadOidcAuthConfig,
  resetOidcVerifyCaches,
  atrClaimsFromJwtPayload,
  assertOidcConfigReady,
  isOidcAuthEnabled,
  verifyOidcBearerTokenEffect,
  resolveOidcAtrClaimsFromHeadersEffect,
  type OidcAuthConfig,
} from "./oidc.js";
export * from "./oidc-service.js";
export {
  AuthPolicyError,
  DEFAULT_FINANCIAL_TOOL_NAMES,
  assertToolPolicyEffect,
  assertClaimsHaveMfaEffect,
  claimsHaveMfaEffect,
  isFinancialToolEffect,
  isMfaRequiredForFinancialToolsEffect,
  resolveFinancialToolNamesEffect,
  AuthPolicyService,
  authPolicyServiceFromEnv,
  AuthPolicyServiceLive,
  createAuthPolicyServiceLayer,
  extractEmailDomain,
  normalizeEmailDomain,
  assertEmailDomainAllowed,
  type AssertToolPolicyOptions,
  type EmailDomainPolicyOptions,
} from "./policy.js";
export {
  normalizeEmailIdentity,
  normalizeEmailIdentityEffect,
  EmailNormalizeLive,
  EmailNormalizeService,
  type NormalizeEmailIdentityOptions,
} from "./email-normalize.js";
export {
  DISPOSABLE_EMAIL_DOMAINS,
  DEFAULT_PASSWORD_THROTTLE_PAIR_MAX_FAILURES,
  DEFAULT_PASSWORD_THROTTLE_IP_MAX_FAILURES,
  DEFAULT_PASSWORD_EMAIL_SLOWDOWN_THRESHOLD,
  DEFAULT_PASSWORD_EMAIL_SLOWDOWN_BASE_MS,
  DEFAULT_PASSWORD_EMAIL_SLOWDOWN_MAX_MS,
  CLAWQL_ABUSE_PROTECTION_TAG,
  EmailAbuseError,
  AbuseProtectionService,
  AbuseProtectionLive,
  emailDomainOf,
  isDisposableEmailDomain,
  canonicalAbuseEmailKey,
  assertEmailNotDisposableEffect,
  consumeAbuseWindowEffect,
  passwordThrottleConfig,
  createInMemoryPasswordThrottleStore,
  postgresPasswordThrottleStore,
  shouldUseSharedPostgresPasswordThrottle,
  resolvePasswordThrottleStore,
  checkPasswordLoginProtectionEffect,
  recordPasswordLoginFailureEffect,
  clearPasswordLoginFailuresEffect,
  resetAbuseProtectionStateForTests,
  type AbuseErrorCode,
  type ConsumeAbuseWindowInput,
  type PasswordCounterBucket,
  type PasswordLoginProtectionCheckResult,
  type PasswordThrottleConfig,
  type PasswordThrottleStore,
} from "./abuse-protection.js";
export * from "./org-idp-routing.js";
export * from "./create-auth.js";
export * from "./auth-layer.js";
export * from "./step-up/index.js";
export {
  connectionCredentialRefusal,
  reportConnectionUpstreamStatus,
  setConnectionCredentialHooks,
  setConnectionSecretsEnvLookup,
  type ConnectionCredentialHooks,
  type ConnectionSecretsEnvLookup,
  isManagedMultiTenant,
  trimProviderCredentialEnv,
} from "./connection-secrets-env-lookup.js";
export {
  mergedAuthHeadersEffect,
  isGoogleDiscoverySpecLabelEffect,
  ProviderAuthHeadersService,
  ProviderAuthHeadersServiceLive,
} from "./provider-auth-headers.js";
export {
  AwsAuthError,
  isAwsSpecLabelEffect,
  resolveAwsCredentialsEffect,
  resolveAwsRegionEffect,
  resolveAwsServiceNameEffect,
  resolveAwsApiBaseUrlEffect,
  applyAwsQueryActionPathEffect,
  awsSigningHostEffect,
  AwsAuthHelpers,
  AwsAuthHelpersLive,
  type AwsCredentials,
} from "./aws-auth.js";
export {
  AwsSigV4Error,
  maybeSignAwsRequestEffect,
  normalizeAwsExecuteUrlEffect,
  AwsSigV4Service,
  AwsSigV4ServiceLive,
  type AwsSignableRequestInit,
} from "./aws-sigv4.js";
export {
  AuthFailureReportRef,
  emitAuthEventEffect,
  noopAuthEventSink,
  authEventSinkFromPromise,
  composeAuthEventSinks,
  type AuthEvent,
  type AuthEventSink,
  type AuthFailureReport,
} from "./audit/auth-events.js";
export {
  AUTH_WORM_GENESIS_HASH,
  AuthWormError,
  AuthWormService,
  authWormLayerForTests,
  authWormLayerFromEnv,
  defaultAuthAuditDbPath,
  hashAuthWormLink,
  listAuthWormRecords,
  resetAuthWormStoreForTests,
  resolveAuthAuditStoreMode,
  sealAuthWormRecord,
  verifyAuthWormChain,
  verifyAuthWormLog,
  type AuthWormRecord,
  type AuthWormStoreMode,
  type AuthWormVerifyResult,
} from "./audit/auth-worm.js";
export {
  createAuthEventSinkFromEnv,
  resetAuthEventSinkCacheForTests,
} from "./audit/auth-worm-sink.js";
export {
  MCP_OAUTH_AUDIT_DISABLED_WARNING,
  MCP_OAUTH_HS256_ONLY_WARNING,
  MCP_OAUTH_ADMIN_KEY_MISSING_WARNING,
  MCP_OAUTH_BOOTSTRAP_INVALID_WARNING,
  ID_JAG_ISSUER_SHARED_KEY_WARNING,
  warnIfMcpOAuthAuditDisabled,
  warnIfMcpOAuthHs256Only,
  warnIfMcpOAuthAdminKeyMissing,
  warnIfMcpOAuthBootstrapInvalid,
  warnIfIdJagIssuerSharesMcpOAuthKey,
} from "./audit/mcp-oauth-startup-warnings.js";
export { isMcpOAuthEnabledFromEnv } from "./inbound/mcp-oauth-enabled.js";
export * from "./api-keys/index.js";
export * from "./oauth/index.js";
export * from "./inbound/index.js";
// SIWE: import `clawql-auth/siwe` (keeps viem off this barrel).
export * from "./stores/index.js";
export * from "./team/index.js";
export * from "./vault/index.js";
export * from "./identity/index.js";

#!/usr/bin/env node
/**
 * ClawQL onboarding CLI: init, doctor, mcp-config, secrets.
 */
import "../host/load-env.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PRODUCT_LIVE_DOCS_ORIGIN, PRODUCT_LIVE_PUBLIC_ORIGIN } from "clawql-core";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { runInit } from "./init.js";
import { formatMcpConfig } from "./mcp-config.js";
import { writeMcpConfigFile, type McpWriteTarget } from "./mcp-config-write.js";
import { runSecretsList, runSecretsSet } from "./secrets-cli.js";
import { onboardExitCode, runOnboard } from "./onboard.js";
import { runOperatorStatus } from "./operator-cli.js";
import {
  runSourcesAdd,
  runSourcesApprove,
  runSourcesDecline,
  runSourcesList,
  runSourcesPropose,
  runSourcesRemove,
} from "./sources-cli.js";
import { runToolkitList, runToolkitShow } from "./toolkit-cli.js";
import { runResume } from "./resume-cli.js";
import { runAgentChatEnvCli } from "./agent-chat-env-cli.js";
import { runHarness, runHarnessNonInteractive, type HarnessId } from "./harness-cli.js";
import {
  parseImageDigestFlags,
  runReleaseCollect,
  runReleaseInit,
  runReleaseManifest,
  runReleasePublish,
  runReleaseVerify,
} from "./release-cli.js";
import {
  runSyncEnsure,
  runSyncInit,
  runSyncPullCmd,
  runSyncPushCmd,
  runSyncStatusCmd,
} from "./sync-cli.js";
import {
  runSandboxEditCmd,
  runSandboxInitCmd,
  runSandboxStatusCmd,
  runSandboxVerifyCmd,
} from "./sandbox-cli.js";
import { runNetworkInitCmd, runNetworkStatusCmd, runNetworkVerifyCmd } from "./network-cli.js";
import {
  runInferenceCacheStatusCmd,
  runInferenceFallbackShowCmd,
  runInferenceKeysCreateCmd,
  runInferenceKeysListCmd,
  runInferenceKeysRevokeCmd,
  runInferencePolicyShowCmd,
  runInferencePipelineWorkerCmd,
  runInferenceCompleteCmd,
  runInferenceEscalationSetTierCmd,
  runInferenceEscalationShowCmd,
  runInferenceExportCmd,
  runInferenceFinetuneCmd,
  runInferenceFinetuneRegisterCmd,
  runInferenceFinetuneRefitCmd,
  runInferenceFinetuneStatusCmd,
  runInferenceLocalSetupCmd,
  runInferenceLogsCmd,
  runInferencePipelineDisableCmd,
  runInferencePipelineEnableCmd,
  runInferencePipelineRunCmd,
  runInferencePipelineStatusCmd,
  runInferenceServeCmd,
  runInferenceSpendCmd,
  runInferenceTraceCmd,
  type InferenceCliOptions,
} from "./inference-cli.js";
import { runGatewayCreate, runGatewayDestroy, runGatewayStatus } from "./gateway-cli.js";
import {
  runStreamsCelldBundleCheck,
  runStreamsCelldDeploy,
  runStreamsCelldDev,
  runStreamsCelldDiagnose,
  runStreamsCelldInstall,
  runStreamsCelldStart,
} from "./streams-cli.js";
import {
  runPaymentsAuditCmd,
  runPaymentsAuditVerifyCmd,
  runPaymentsPlanShowCmd,
  runPaymentsPlanUpgradeCmd,
  runPaymentsSpendReportCmd,
  runPaymentsStripeCustomerCreateCmd,
  runPaymentsStripeInvoiceCreateCmd,
  runPaymentsStripeSetupCmd,
  runPaymentsStripeSubscriptionCreateCmd,
  runPaymentsStripeWebhookListenCmd,
  runPaymentsStripeWebhookVerifyCmd,
  runPaymentsStripeWebhookListCmd,
  runPaymentsStripeWebhookRetryCmd,
  runPaymentsStripeWebhookDismissCmd,
  runPaymentsStripeMeterReportCmd,
  runPaymentsStripeCatalogEnsureCmd,
  runPaymentsStripeCatalogValidateCmd,
  runPaymentsStripeCheckoutCreateCmd,
  runPaymentsUsageReportCmd,
  runPaymentsX402GateCmd,
  runPaymentsX402GateListCmd,
  runPaymentsX402ReconcileCmd,
  runPaymentsX402VerifyCmd,
  runPaymentsX402WalletSetupCmd,
  runPaymentsOutboundApproveCmd,
  runPaymentsOperatorKeyGenerateCmd,
  runPaymentsPayoutConnectCreateCmd,
  runPaymentsPayoutConnectLinkCmd,
  runPaymentsPayoutCreateCmd,
  runPaymentsPayoutPreferCmd,
  runPaymentsRampFundCreateCmd,
  runPaymentsRampCardIssueCmd,
  runPaymentsRampAgentCardIssueCmd,
  runPaymentsCfwHandleResolveCmd,
  runPaymentsCfwWalletCreateCmd,
  runPaymentsCfwWalletStatusCmd,
  runPaymentsCfwWalletRevokeCmd,
  runPaymentsOfframpSessionCmd,
  runPaymentsOfframpWebhookCmd,
  runPaymentsCreditsShowCmd,
  runPaymentsCreditsBankLinkCmd,
  runPaymentsCreditsTopupCmd,
  runPaymentsCreditsTransferCmd,
  runPaymentsCreditsPayCmd,
  runPaymentsCreditsActivityCmd,
  runPaymentsCreditsLinkCmd,
  runPaymentsCreditsQrCmd,
  runPaymentsCreditsDirectoryClaimCmd,
  runPaymentsCreditsDirectoryShowCmd,
  runPaymentsCreditsDirectoryListCmd,
  runPaymentsCreditsDirectoryReleaseCmd,
  runPaymentsCreditsContactsAddCmd,
  runPaymentsCreditsContactsListCmd,
  runPaymentsCreditsContactsRemoveCmd,
  runPaymentsCreditsContactsShowCmd,
  runPaymentsCreditsRequestCreateCmd,
  runPaymentsCreditsInvoiceCmd,
  runPaymentsCreditsRequestListCmd,
  runPaymentsCreditsRequestShowCmd,
  runPaymentsCreditsRequestClaimInviteCmd,
  runPaymentsCreditsRequestAcceptCmd,
  runPaymentsCreditsRequestDeclineCmd,
  runPaymentsCreditsRequestCancelCmd,
  runPaymentsCreditsRequestSendInviteCmd,
  runPaymentsCreditsStepUpEnrollCmd,
  runPaymentsCreditsStepUpShowCmd,
  runPaymentsOrgAllocateCmd,
  runPaymentsOrgCreateCmd,
  runPaymentsOrgProvisionCmd,
  runPaymentsOrgReportUsageCmd,
  runPaymentsOrgDistributeCmd,
  runPaymentsOrgInviteCmd,
  runPaymentsOrgMembersCmd,
  runPaymentsOrgRemoveCmd,
  runPaymentsOrgShowCmd,
  runPaymentsOrgSpendCmd,
  runPaymentsOrgSsoCmd,
  runPaymentsOrgSuspendCmd,
  runPaymentsCompensationBalanceCmd,
  runPaymentsCompensationDepositCmd,
  runPaymentsCompensationCashoutCmd,
  runPaymentsCompensationApproveCmd,
  runPaymentsCompensationConfirmCmd,
  runPaymentsCompensationCancelCmd,
  runPaymentsCompensationSettleCmd,
  runPaymentsAccountingExportCmd,
  runPaymentsTaxEvidenceCmd,
  runPaymentsTaxProfileSetCmd,
  runPaymentsTaxProfileShowCmd,
  type PaymentsCliOptions,
} from "./payments-cli.js";
import {
  runOntologyCreateEntity,
  runOntologyGenerate,
  runOntologyImport,
  runOntologyInit,
  runOntologyLint,
  runOntologyScaffold,
  runOntologyMeta,
} from "./ontology-cli.js";
import { runMemoryLint, runMemoryMigrate, runMemoryQuery, runMemoryRebuild } from "./memory-cli.js";
import { runStateMigrate } from "./state-cli.js";
import { runSecurityCelld, runSecurityInject } from "./security-cli.js";
import { runWormRepairDialect } from "./worm-cli.js";

type Command =
  | "init"
  | "doctor"
  | "mcp-config"
  | "secrets"
  | "onboard"
  | "operator"
  | "sources"
  | "toolkit"
  | "resume"
  | "release"
  | "ontology"
  | "memory"
  | "documents"
  | "state"
  | "sync"
  | "sandbox"
  | "network"
  | "inference"
  | "runner"
  | "gateway"
  | "streams"
  | "payments"
  | "security"
  | "agent-chat-env"
  | "worm"
  | "claude"
  | "codex"
  | "cursor"
  | "opencode"
  | "install"
  | "version"
  | "help";

function parse(argv: string[]): {
  cmd: Command;
  subcmd?: string;
  flags: Record<string, string | boolean>;
  rest: string[];
} {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--yes" || a === "-y") flags.yes = true;
    else if (a === "--version" || a === "-V") flags.version = true;
    else if (a === "--interactive" || a === "-i") flags.interactive = true;
    else if (a === "--verbose" || a === "-v") flags.verbose = true;
    else if (a === "--smoke") flags.smoke = true;
    else if (a === "--push-vault") flags.pushVault = true;
    else if (a === "--networking") flags.networking = true;
    else if (a === "--offer-derp") flags.offerDerp = true;
    else if (a === "--http") flags.http = true;
    else if (a === "--background") flags.background = true;
    else if (a === "--no-sandbox") flags.noSandbox = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--json") flags.json = true;
    else if (a === "--from-env") flags.fromEnv = argv[++i] ?? ".env";
    else if (a === "--from-files") flags.fromFiles = true;
    else if (a === "--home") flags.home = argv[++i] ?? "";
    else if (a === "--root") flags.root = argv[++i] ?? "";
    else if (a === "--url") flags.url = argv[++i] ?? "";
    else if (a === "--write") flags.write = argv[++i] ?? "";
    else if (a.startsWith("--write=")) flags.write = a.slice("--write=".length);
    else if (a.startsWith("--write-mcp=")) flags.writeMcp = a.slice("--write-mcp=".length);
    else if (a === "--skip-smoke") flags.skipSmoke = true;
    else if (a === "--skip-mcp-write") flags.skipMcpWrite = true;
    else if (a === "--name") flags.name = argv[++i] ?? "";
    else if (a === "--kind") flags.kind = argv[++i] ?? "";
    else if (a === "--id") flags.id = argv[++i] ?? "";
    else if (a === "--command") flags.command = argv[++i] ?? "";
    else if (a === "--args") flags.args = argv[++i] ?? "";
    else if (a === "--tag") flags.tag = argv[++i] ?? "";
    else if (a === "--sbom") flags.sbom = argv[++i] ?? "";
    else if (a === "--npm-tgz") flags.npmTgz = argv[++i] ?? "";
    else if (a === "--github") flags.github = true;
    else if (a === "--stage-ipfs") flags.stageIpfs = true;
    else if (a === "--permanent") flags.permanent = true;
    else if (a === "--encrypt") flags.encrypt = true;
    else if (a === "--no-copy") flags.noCopy = true;
    else if (a === "--dir") flags.dir = argv[++i] ?? "";
    else if (a === "--out") flags.out = argv[++i] ?? "";
    else if (a === "--schema") flags.schema = argv[++i] ?? "";
    else if (a === "--pack") flags.pack = argv[++i] ?? "";
    else if (a === "--document-type") flags.documentType = argv[++i] ?? "";
    else if (a === "--ttl") flags.ttl = argv[++i] ?? "";
    else if (a === "--entity-id") flags.entityId = argv[++i] ?? "";
    else if (a === "--check") flags.check = true;
    else if (a === "--strict") flags.strict = true;
    else if (a === "--skip-lint") flags.skipLint = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--no-topups") flags.noTopUps = true;
    else if (a === "--no-meter") flags.noMeter = true;
    else if (a === "--force") flags.force = true;
    else if (a === "--decline") flags.decline = true;
    else if (a === "--provider") flags.provider = argv[++i] ?? "";
    else if (a === "--bucket") flags.bucket = argv[++i] ?? "";
    else if (a === "--project") flags.project = argv[++i] ?? "";
    else if (a === "--endpoint") flags.endpoint = argv[++i] ?? "";
    else if (a === "--region") flags.region = argv[++i] ?? "";
    else if (a === "--listen") flags.listen = argv[++i] ?? "";
    else if (a === "--advertise") flags.advertise = argv[++i] ?? "";
    else if (a === "--internal-listen") flags.internalListen = argv[++i] ?? "";
    else if (a === "--prefix") flags.prefix = argv[++i] ?? "";
    else if (a === "--location") flags.location = argv[++i] ?? "";
    else if (a === "--path") flags.path = argv[++i] ?? "";
    else if (a === "--harness") flags.harness = argv[++i] ?? "";
    else if (a === "--port") flags.port = argv[++i] ?? "";
    else if (a === "--model") flags.model = argv[++i] ?? "";
    else if (a === "--mode") flags.mode = argv[++i] ?? "";
    else if (a === "--target") flags.target = argv[++i] ?? "";
    else if (a === "--message") flags.message = argv[++i] ?? "";
    else if (a === "--non-interactive") flags.nonInteractive = true;
    else if (a === "--no-start") flags.noStart = true;
    else if (a === "--profile") flags.profile = argv[++i] ?? "";
    else if (a === "--task-file") flags.taskFile = argv[++i] ?? "";
    else if (a === "--workdir") flags.workdir = argv[++i] ?? "";
    else if (a === "--timeout") flags.timeout = argv[++i] ?? "";
    else if (a === "--inference-url") flags.inferenceUrl = argv[++i] ?? "";
    else if (a === "--correlation-id") flags.correlationId = argv[++i] ?? "";
    else if (a === "--since") flags.since = argv[++i] ?? "";
    else if (a === "--limit") flags.limit = argv[++i] ?? "";
    else if (a === "--group-by") flags.groupBy = argv[++i] ?? "";
    else if (a === "--output") flags.output = argv[++i] ?? "";
    else if (a === "--format") flags.format = argv[++i] ?? "";
    else if (a === "--verdict") flags.verdict = argv[++i] ?? "";
    else if (a === "--min-score") flags.minScore = argv[++i] ?? "";
    else if (a === "--date-from") flags.dateFrom = argv[++i] ?? "";
    else if (a === "--date-to") flags.dateTo = argv[++i] ?? "";
    else if (a === "--max-latency-ms") flags.maxLatencyMs = argv[++i] ?? "";
    else if (a === "--min-token-efficiency") flags.minTokenEfficiency = argv[++i] ?? "";
    else if (a === "--exclude-cache-hits") flags.excludeCacheHits = true;
    else if (a === "--no-pii-scrub") flags.noPiiScrub = true;
    else if (a === "--write-manifest") flags.writeManifest = true;
    else if (a === "--no-write-manifest") flags.writeManifest = false;
    else if (a === "--okf-verified") flags.okfVerified = argv[++i] ?? "";
    else if (a === "--okf-status") flags.okfStatus = argv[++i] ?? "";
    else if (a === "--vault-ref") flags.vaultRef = argv[++i] ?? "";
    else if (a === "--vault") flags.vault = argv[++i] ?? "";
    else if (a === "--scan-root") flags.scanRoot = argv[++i] ?? "";
    else if (a === "--okf-version") flags.okfVersion = argv[++i] ?? "";
    else if (a === "--check-stale") flags.checkStale = true;
    else if (a === "--no-check-stale") flags.checkStale = false;
    else if (a === "--open-prs") flags.openPrs = true;
    else if (a === "--require-worm-ref") flags.requireWormRef = true;
    else if (a === "--filter") flags.filter = argv[++i] ?? "";
    else if (a === "--bundle") flags.bundle = argv[++i] ?? "";
    else if (a === "--target-model") flags.targetModel = argv[++i] ?? "";
    else if (a === "--dataset") flags.dataset = argv[++i] ?? "";
    else if (a === "--manifest") flags.manifest = argv[++i] ?? "";
    else if (a === "--base-model") flags.baseModel = argv[++i] ?? "";
    else if (a === "--register-as") flags.registerAs = argv[++i] ?? "";
    else if (a === "--job-id") flags.jobId = argv[++i] ?? "";
    else if (a === "--tier") flags.tier = argv[++i] ?? "";
    else if (a === "--alias") flags.alias = argv[++i] ?? "";
    else if (a === "--schedule") flags.schedule = argv[++i] ?? "";
    else if (a === "--min-samples") flags.minSamples = argv[++i] ?? "";
    else if (a === "--target-tier") flags.targetTier = argv[++i] ?? "";
    else if (a === "--evaluate-before-promote") flags.evaluateBeforePromote = true;
    else if (a === "--output-dir") flags.outputDir = argv[++i] ?? "";
    else if (a === "--team") flags.team = argv[++i] ?? "";
    else if (a === "--budget-usd") flags.budgetUsd = argv[++i] ?? "";
    else if (a === "--rate-limit") flags.rateLimit = argv[++i] ?? "";
    else if (a === "--email") flags.email = argv[++i] ?? "";
    else if (a === "--customer") flags.customer = argv[++i] ?? "";
    else if (a === "--plan") flags.plan = argv[++i] ?? "";
    else if (a === "--org-name") flags.orgName = argv[++i] ?? "";
    else if (a === "--success-url") flags.successUrl = argv[++i] ?? "";
    else if (a === "--cancel-url") flags.cancelUrl = argv[++i] ?? "";
    else if (a === "--amount") flags.amount = argv[++i] ?? "";
    else if (a === "--payment-method") flags.paymentMethodId = argv[++i] ?? "";
    else if (a === "--return-url") flags.returnUrl = argv[++i] ?? "";
    else if (a === "--address") flags.address = argv[++i] ?? "";
    else if (a === "--asset") flags.asset = argv[++i] ?? "";
    else if (a === "--resource") flags.resource = argv[++i] ?? "";
    else if (a === "--tool") flags.tool = argv[++i] ?? "";
    else if (a === "--price") flags.price = argv[++i] ?? "";
    else if (a === "--tx-hash") flags.txHash = argv[++i] ?? "";
    else if (a === "--signature") flags.signature = argv[++i] ?? "";
    else if (a === "--payer") flags.payer = argv[++i] ?? "";
    else if (a === "--date") flags.date = argv[++i] ?? "";
    else if (a === "--month") flags.month = argv[++i] ?? "";
    else if (a === "--account-id" || a === "--account") flags.accountId = argv[++i] ?? "";
    else if (a === "--publishable-key") flags.publishableKey = argv[++i] ?? "";
    else if (a === "--webhook-secret") flags.webhookSecret = argv[++i] ?? "";
    else if (a === "--payload") flags.payloadPath = argv[++i] ?? "";
    else if (a === "--process") flags.process = true;
    else if (a === "--facilitator-url") flags.facilitatorUrl = argv[++i] ?? "";
    else if (a === "--tenant-id" || a === "--tenant") flags.tenantId = argv[++i] ?? "";
    else if (a === "--principal") flags.principal = argv[++i] ?? "";
    else if (a === "--org-id") flags.orgId = argv[++i] ?? "";
    else if (a === "--actor-tenant") flags.actorTenantId = argv[++i] ?? "";
    else if (a === "--billing-mode") flags.billingMode = argv[++i] ?? "";
    else if (a === "--created-via") flags.createdVia = argv[++i] ?? "";
    else if (a === "--member-emails") flags.memberEmails = argv[++i] ?? "";
    else if (a === "--stripe-customer") flags.stripeCustomerId = argv[++i] ?? "";
    else if (a === "--stripe-subscription") flags.stripeSubscriptionId = argv[++i] ?? "";
    else if (a === "--overage") flags.overageUnits = argv[++i] ?? "";
    else if (a === "--member-tenant") flags.memberTenantId = argv[++i] ?? "";
    else if (a === "--domains") flags.domains = argv[++i] ?? "";
    else if (a === "--allocation-role") flags.allocationRoleId = argv[++i] ?? "";
    else if (a === "--prometheus") flags.prometheus = true;
    else if (a === "--include-worm") flags.includeWorm = true;
    else if (a === "--destination") flags.destination = argv[++i] ?? "";
    else if (a === "--creator" || a === "--creator-id") flags.creatorId = argv[++i] ?? "";
    else if (a === "--wallet") flags.wallet = argv[++i] ?? "";
    else if (a === "--method") flags.method = argv[++i] ?? "";
    else if (a === "--country") flags.country = argv[++i] ?? "";
    else if (a === "--refresh-url") flags.refreshUrl = argv[++i] ?? "";
    else if (a === "--user-id") flags.userId = argv[++i] ?? "";
    else if (a === "--agent-id" || a === "--agent") flags.agentId = argv[++i] ?? "";
    else if (a === "--show-secrets") flags.showSecrets = true;
    else if (a === "--vendor-ids") flags.vendorIds = argv[++i] ?? "";
    else if (a === "--allowance") flags.allowance = argv[++i] ?? "";
    else if (a === "--max-tx") flags.maxTx = argv[++i] ?? "";
    else if (a === "--merchant") {
      const v = argv[++i] ?? "";
      const prev = typeof flags.merchant === "string" ? flags.merchant : "";
      flags.merchant = prev ? `${prev},${v}` : v;
    } else if (a === "--wallet-id") flags.walletId = argv[++i] ?? "";
    else if (a === "--handle") flags.handle = argv[++i] ?? "";
    else if (a === "--interval") flags.interval = argv[++i] ?? "";
    else if (a === "--action-id") flags.actionId = argv[++i] ?? "";
    else if (a === "--outcome") flags.outcome = argv[++i] ?? "";
    else if (a === "--payout-id") flags.payoutId = argv[++i] ?? "";
    else if (a === "--balance-taken") flags.balanceTaken = argv[++i] ?? "";
    else if (a === "--code") flags.code = argv[++i] ?? "";
    else if (a === "--reason") flags.reason = argv[++i] ?? "";
    else if (a === "--session-id") flags.sessionId = argv[++i] ?? "";
    else if (a === "--recruitment-id") flags.recruitmentId = argv[++i] ?? "";
    else if (a === "--source") flags.source = argv[++i] ?? "";
    else if (a === "--confirm") flags.confirm = true;
    else if (a === "--skip-verify") flags.skipVerify = true;
    else if (a === "--from") flags.dateFrom = argv[++i] ?? "";
    else if (a === "--to") {
      const v = argv[++i] ?? "";
      // Accounting uses ISO dates; P2P pay uses @handle / payee strings.
      if (/^\d{4}-\d{2}-\d{2}/.test(v)) flags.dateTo = v;
      else flags.payTo = v;
    } else if (a === "--to-handle" || a === "--handle") flags.toHandle = argv[++i] ?? "";
    else if (a === "--display-name") flags.displayName = argv[++i] ?? "";
    else if (a === "--request-id") flags.requestId = argv[++i] ?? "";
    else if (a === "--token" || a === "--invite-token") flags.inviteToken = argv[++i] ?? "";
    else if (a === "--turn-token") flags.turnToken = argv[++i] ?? "";
    else if (a === "--console-url") flags.consoleUrl = argv[++i] ?? "";
    else if (a === "--child-session-id") flags.childSessionId = argv[++i] ?? "";
    else if (a === "--prompt") flags.prompt = argv[++i] ?? "";
    else if (a === "--timeout-ms") flags.timeoutMs = argv[++i] ?? "";
    else if (a === "--repository") flags.repository = argv[++i] ?? "";
    else if (a === "--role") flags.requestRole = argv[++i] ?? "";
    else if (a === "--status") flags.requestStatus = argv[++i] ?? "";
    else if (a === "--tax-year") flags.taxYear = argv[++i] ?? "";
    else if (a === "--party-id") flags.partyId = argv[++i] ?? "";
    else if (a === "--tax-form") flags.taxForm = argv[++i] ?? "";
    else if (a === "--collected") flags.collected = true;
    else if (a === "--tax-profile-ref") flags.taxProfileRef = argv[++i] ?? "";
    else if (a === "--to-tenant" || a === "--recipient") flags.toTenantId = argv[++i] ?? "";
    else if (a === "--from-tenant") flags.fromTenantId = argv[++i] ?? "";
    else if (a === "--idempotency-key") flags.idempotencyKey = argv[++i] ?? "";
    else if (a === "--note") flags.note = argv[++i] ?? "";
    else if (a === "--parse") flags.parseDeepLink = argv[++i] ?? "";
    else if (a === "--phone") flags.phone = argv[++i] ?? "";
    else if (a === "--verified") flags.phoneVerified = true;
    else if (a === "--contact-id") flags.contactId = argv[++i] ?? "";
    else if (a === "--label") flags.label = argv[++i] ?? "";
    else if (a === "--send-email") flags.sendEmail = true;
    else if (a === "--email-dry-run" || a === "--dry-run-email") flags.emailDryRun = true;
    else if (a === "--totp") flags.totp = argv[++i] ?? "";
    else if (a === "--direct") flags.direct = true;
    else if (a.startsWith("--image-digest=")) {
      const prev = typeof flags.imageDigest === "string" ? flags.imageDigest : "";
      flags.imageDigest = prev
        ? `${prev},${a.slice("--image-digest=".length)}`
        : a.slice("--image-digest=".length);
    } else if (a === "--image-digest") {
      const v = argv[++i] ?? "";
      const prev = typeof flags.imageDigest === "string" ? flags.imageDigest : "";
      flags.imageDigest = prev ? `${prev},${v}` : v;
    } else if (!a.startsWith("-")) positional.push(a);
  }
  const cmd = (positional[0] ?? "help") as Command;
  const subcmd =
    cmd === "secrets" ||
    cmd === "operator" ||
    cmd === "sources" ||
    cmd === "toolkit" ||
    cmd === "release" ||
    cmd === "ontology" ||
    cmd === "memory" ||
    cmd === "documents" ||
    cmd === "state" ||
    cmd === "sync" ||
    cmd === "sandbox" ||
    cmd === "network" ||
    cmd === "inference" ||
    cmd === "runner" ||
    cmd === "gateway" ||
    cmd === "streams" ||
    cmd === "payments" ||
    cmd === "security" ||
    cmd === "agent-chat-env"
      ? positional[1]
      : undefined;
  const rest =
    cmd === "secrets" ||
    cmd === "operator" ||
    cmd === "sources" ||
    cmd === "toolkit" ||
    cmd === "sync" ||
    cmd === "sandbox" ||
    cmd === "network" ||
    cmd === "inference" ||
    cmd === "runner" ||
    cmd === "gateway" ||
    cmd === "streams" ||
    cmd === "payments" ||
    cmd === "security"
      ? positional.slice(2)
      : cmd === "release" || cmd === "ontology" || cmd === "memory" || cmd === "state"
        ? positional.slice(2)
        : positional.slice(1);
  return { cmd, subcmd, flags, rest };
}

function parseWriteTarget(raw: string | boolean | undefined): McpWriteTarget | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  if (raw === "cursor" || raw === "claude-desktop") return raw;
  throw new Error(`--write must be cursor or claude-desktop (got: ${raw})`);
}

function printHelp(): void {
  console.log(`Ontologiql CLI (built on ClawQL) — vault-first setup (better than copying tokens into mcp.json)

Usage:
  ontologiql onboard [--yes] [--interactive] [--from-env .env] [--write-mcp=cursor] [--skip-smoke] [--skip-mcp-write]
  ontologiql init [--yes] [--interactive] [--from-env .env] [--push-vault] [--write-mcp=cursor] [--home DIR] [--networking] [--offer-derp]
  ontologiql doctor [--verbose] [--smoke]
  ontologiql security inject --mode direct|indirect|multistep [--target staging] [--json]
  ontologiql security celld [--json]
  ontologiql secrets list
  ontologiql secrets set <github|slack|linear|…> [value]
  ontologiql mcp-config [--json] [--write cursor|claude-desktop] [--http] [--url http://host/mcp]
  ontologiql sources list | add <url> [--name NAME] [--kind openapi|discovery|graphql|grpc|mcp|cli|webmcp] | remove <id>
  ontologiql sources propose <url> [--name NAME] [--kind KIND] [--commit] | approve <psp_…> | decline <psp_…>
  ontologiql sources add --kind cli --command <bin> [--args a,b] [--name NAME]
  ontologiql sources add --kind webmcp <https-url> [--name NAME] [--webmcp-cdp-url http://127.0.0.1:9222]
  ontologiql toolkit list | show <id>
  ontologiql resume <executionId> | ontologiql resume --decline <executionId>
  ontologiql agent-chat-env list|start-child|prompt-child|wait-child --token TOKEN --console-url URL
  ontologiql release init | collect | manifest | publish | verify <path>
  ontologiql ontology lint [--dir PATH] [files...] | generate --out DIR [--dir PATH]
  ontologiql ontology init | create-entity <Name> | import --pack legal
  ontologiql ontology scaffold --schema FILE [--document-type TYPE] [--ttl session|permanent|SECONDS]
  ontologiql ontology meta status | patterns --document-type TYPE | promote --check | promote --document-type TYPE --output DIR
  ontologiql memory lint [--vault DIR] [--check-stale] [--open-prs] [--json]
  ontologiql memory migrate --okf-version 0.2 [--vault DIR] [--dry-run]
  ontologiql memory query --filter 'type == decision' [--vault DIR]
  ontologiql memory rebuild [--vault DIR] [--scan-root REL] [--json]
  ontologiql state migrate --from-files [--dry-run] [--home DIR] [--json]
  ontologiql sync init | ensure | push | pull | status [--dry-run] [--force]
  ontologiql sandbox init | verify | status | edit --harness claude [--path DIR] [--skip-verify]
  ontologiql network init | verify | status [--home DIR] [--offer-derp]
  ontologiql runner pair --code <code> [--url https://cloud.ontologiql.com] [--label <name>]
  ontologiql runner up [--background] [--no-sandbox]
  ontologiql runner status
  ontologiql runner projects add <folder> | list | remove <id>
  ontologiql runner unpair
  ontologiql inference local-setup [--dry-run]
  ontologiql inference serve [--port 8080] | complete --model <provider/model> --message <text>
  ontologiql inference logs [--model M] [--since 24h] [--limit 50] | trace --correlation-id <id> | spend [--group-by model]
  ontologiql inference export --output <path.jsonl|dir> [--verdict passed] [--format openai-jsonl|portal-bundle]
  ontologiql inference export --okf-verified human --okf-status current --format portal-bundle --output ./adapters/x/
  ontologiql inference finetune --dataset <path> --base-model <model> [--provider openai|anthropic]
  ontologiql inference escalation show | set-tier --tier frugal --model ollama/phi4-custom
  ontologiql inference pipeline enable [--schedule "0 2 * * 0"] [--min-samples 500] | status | disable | run
  ontologiql inference finetune status --job-id <id> | register --job-id <id> --tier frugal --alias <model>
  ontologiql inference finetune refit --bundle <task_latent.pt|dir> --target-model <model> --output <dir>
  ontologiql payments plan show | upgrade --tier team | usage report [--month YYYY-MM]
  ontologiql payments stripe setup | customer create --email user@acme.com | subscription create | invoice create | catalog ensure [--dry-run] | catalog validate | checkout create --plan pro --org-name X --email Y --success-url U --cancel-url U | webhook verify | webhook list | webhook retry <eventId> | webhook dismiss <eventId> --reason "..."
  ontologiql payments approve <quoteDigest> [--principal operator:name]
                  # Tenant from CLAWQL_TENANT_ID only; refused in harness / regulated
  ontologiql payments operator-key generate [--json]
                  # Mint 32-byte random key + CLAWQL_OPERATOR_APPROVE_KEY_HASH (store key in password manager)
  ontologiql payments x402 wallet setup --address 0x... | gate --tool knowledge_search --price 0.001 | verify | reconcile
  ontologiql payments payout connect create --email creator@x.com | connect link --account acct_xxx | create --amount 25 | prefer --creator id --method bank
  ontologiql payments ramp fund create --limit 500 | card issue --user-id U --limit 100 | agent-card issue --user-id U --amount 25
  ontologiql payments cloudflare-wallet handle resolve [--handle clawql.cloudflare.pay]
  ontologiql payments cloudflare-wallet virtual-wallet create --agent A --allowance 50 [--max-tx 10]
  ontologiql payments offramp session --amount 25 --wallet 0x… [--provider moonpay|transak]
  ontologiql payments offramp webhook --provider moonpay --payload ./body.json --signature t=…,s=… --process
  ontologiql payments compensation balance|deposit|cashout|approve|confirm|cancel|settle --agent ID …
  ontologiql payments spend report [--group-by provider|tenant|plan] | audit [--correlation-id ID]
  ontologiql payments accounting export --date-from|--from YYYY-MM-DD --date-to|--to YYYY-MM-DD [--format csv|json|qb-csv|xero-csv]
  ontologiql payments accounting tax-evidence --tax-year YYYY [--format pack|json|markdown]
  ontologiql payments tax-profile set --party-id ID --tax-form 1099nec|none|unknown [--collected]
  ontologiql payments tax-profile show [--party-id ID]
  ontologiql payments credits show | bank-link --customer cus_xxx | topup --customer cus_xxx --amount 25
  ontologiql payments credits directory claim --email you@acme.com [--handle alice] [--phone +1555…] [--verified]
  ontologiql payments credits directory show|list|release --email … | --handle @alice | --phone +1555…
  ontologiql payments credits contacts add|list|show|remove --to … | --contact-id UUID [--label …]
  ontologiql payments credits pay --to +15551234567|--to you@acme.com|--to @alice --amount 10
  ontologiql payments credits pay --to you@acme.com|--to @alice --amount 10 [--note coffee]
  ontologiql payments credits link --to @alice|--to you@acme.com [--amount 10] | --request-id UUID | --parse URI
  ontologiql payments credits qr --to @alice [--amount 10] [--out pay.svg]
  ontologiql payments credits activity [--tenant-id ID] [--limit 25] [--filter money|transfers|requests|all]
  ontologiql payments credits request|invoice --to newbie@acme.com|--to @bob --amount 25 [--note …]
  ontologiql payments credits request list|show|accept|decline|cancel|claim-invite|send-invite …
  ontologiql payments credits request --to newbie@acme.com --amount 25 --send-email [--email-dry-run]
  ontologiql payments credits transfer --to-tenant other-tenant --amount 10
  ontologiql payments credits transfer --confirm --action-id UUID --code HEX [--totp NNNNNN]
  ontologiql payments credits step-up enroll|show [--tenant-id ID] [--show-secrets]
  ontologiql payments org create --org-id acme --actor-tenant cfo [--domains acme.com]
  ontologiql payments org provision --email owner@acme.com --name Acme [--org-id acme] [--plan team] [--billing-mode stripe_invoice]
  ontologiql payments org report-usage --org-id acme [--month YYYY-MM] [--overage N]
  ontologiql payments org sso --org-id acme --actor-tenant cfo --domains acme.com
  ontologiql payments org invite --org-id acme --actor-tenant cfo --email intern@acme.com [--role intern]
  ontologiql payments org members|spend|allocate|distribute|suspend|remove --org-id acme …
  ontologiql claude | codex | cursor | opencode [-- harness args...]
  ontologiql claude --non-interactive --model <id> --task-file <path> [--workdir DIR] [--timeout SECS]
  ontologiql operator status

Harness (MCP pre-wired):
  ontologiql claude     Claude Code / Claude Desktop MCP config + launch claude on PATH
  ontologiql codex      ~/.codex/config.toml + launch codex
  ontologiql cursor     ~/.cursor/mcp.json + launch cursor
  ontologiql opencode   ~/.config/opencode/opencode.json + launch opencode
  Headless (OpenBench): --non-interactive --task-file|--message [--model] [--workdir] [--timeout]

Install (local script):
  curl -fsSL ${PRODUCT_LIVE_PUBLIC_ORIGIN}/install | bash

release (Layer 0 — immutable releases):
  init            Write .clawql/release.json (+ signed commits by default)
  collect         Print manifest JSON (git commit, SBOM, npm tgz, image digests)
  manifest        Write releases/vX.Y.Z/manifest.json
  publish         manifest + optional --github / --stage-ipfs / --permanent / --encrypt
  verify <target> Verify bundle, manifest.json, or Arweave tx id

ontology (ADR 0009 — enterprise Ontology + meta-ontology v0.1):
  lint            Validate entity YAML against packages/clawql-ontology/schemas/ontology/entity.schema.json
  generate        Emit read MCP tools.json + TypeScript stub (--out DIR)
  scaffold        Layer 2: scaffold CQE entity from JSON Schema
  meta            Layer 3: status | patterns | promote

documents (self-hosted, no API key):
  policy          Show whether cloud models may read uploads
  allow-cloud     Allow named providers: --provider anthropic,openai
  keep-local      Keep uploads off every AI provider

memory (OKF v0.2 vault):
  lint            Validate OKF trust signals (--check-stale, --open-prs)
  migrate         Non-destructive migrate to okf_version 0.2
  query           Filter notes by verified.by / type / status
  rebuild         Full catalog (index.md / _INDEX_*) and memory.db rebuild
                  Vault: --vault or CLAWQL_OBSIDIAN_VAULT_PATH
                  Titles edited outside Ontologiql are re-read (no partial mutations)

operator:
  status          List ClawQLInstance CRs and tier-spec ConfigMaps (requires kubeconfig)

onboard:
  End-to-end first run: init → doctor --smoke (MCP write opt-in via --write-mcp=cursor)
  Same flags as init plus --skip-smoke and --skip-mcp-write

init:
  Creates ~/.ClawQL (Memory/, Dashboard/, vault/providers.json, clawql.env).
  Provider API keys go in vault/providers.json (mode 0600) — same shape as HashiCorp secret/clawql/providers.
  Sets CLAWQL_OBSIDIAN_VAULT_PATH so memory_ingest / memory_recall work out of the box.

  --interactive   Prompt for default-stack tokens (hidden input on Unix TTY)
  --from-env      Import recognized keys from a .env file into the local vault
  --push-vault    When VAULT_TOKEN is set, sync to HashiCorp Vault (K8s / Helm path)
  --write-mcp     Write MCP config for cursor or claude-desktop (with .bak backup)

doctor:
  Runtime ladder (celld → Bun → Node), Ontologiql home, memory vault, secrets, HTTP /healthz
  TTY prompts to install celld/Bun when missing; refuse continues down the ladder
  --smoke         Release manifest verify (when present) + MCP tools/list + search
                  (non-interactive ladder messaging only)

Environment (Layer 0):
  CLAWQL_RELEASE_MANIFEST       Path to manifest.json — verify at MCP startup (optional)
  CLAWQL_RELEASE_MANIFEST_STRICT=1  Fail startup on verify error (default strict when NODE_ENV=production)

secrets:
  list            Show configured provider keys (masked)
  set             Set one key in vault/providers.json (prompts if value omitted)

sync (team shared memory — R2 default):
  init            Write ~/.ClawQL/sync.json (bucket + prefix; credentials via env/vault)
  ensure          Create bucket if missing (R2/S3), then write sync.json
                  R2: S3 Admin keys and/or CLOUDFLARE_API_TOKEN + CLAWQL_R2_ACCOUNT_ID
                  Default bucket: clawql-team-vault  prefix: teams/shared/
  push            Upload Memory/, sources/, chats/ to the team bucket
  pull            Download team notes to this machine
  status          Compare local vs remote manifest
  Default provider: r2 (Cloudflare). Also: s3, gcs (S3-compatible API).
  Secrets (providers.json) are never uploaded.

sandbox (local agent containment — macOS Seatbelt, fail-closed):
  init            Per-harness profiles (claude.sb, codex.sb, …) + Claude settings.json
  verify          Containment probes — kernel blocks writes outside WORK_DIR
  status          Active profile per harness
  edit --harness  Open harness profile in $EDITOR (e.g. claude, codex)
  Harness launch: sandbox-exec -f ~/.ClawQL/sandbox/{harness}.sb -D WORK_DIR=…
  Fail closed — never launches unsandboxed when verification fails.

mcp-config:
  Print or write MCP JSON for Cursor / Claude (stdio — secrets loaded from vault at server startup)

inference (gateway MVP):
  local-setup     Detect hardware, select a local checkpoint, print install/start commands [--dry-run]
  serve           OpenAI-compatible HTTP gateway (/healthz, /v1/models, /v1/chat/completions, stream)
  complete        One-shot completion for scripting/debug
  logs            Recent inference records from the call store
  trace           Records for a correlation_id (links to ouroboros / WORM lineage)
  spend           Token usage rollup by model, provider, or tier
  export          Verdict/OKF-filtered dataset export (JSONL or portal-bundle) + manifest
  finetune        Submit fine-tuning job; subcommands: status, register, refit
  escalation      show tier map | set-tier --tier <tier> --model <id>
  pipeline        enable | status | disable | run | worker (scheduled auto-export)
  cache           Semantic cache config (CLAWQL_INFERENCE_SEMANTIC_CACHE=1)
  fallback        Per-tier / per-model provider fallback chains
  keys            create | list | revoke virtual API keys (per-team budgets)
  policy          Show effective inference policy (tiers, cache, export rules)
  Providers: openai, anthropic, ollama via provider/model ids (e.g. ollama/phi4)
  Store: CLAWQL_INFERENCE_STORE=memory|jsonl|postgres|off (default jsonl when CLAWQL_HOME set)
  Cache: CLAWQL_INFERENCE_SEMANTIC_CACHE=1, CLAWQL_INFERENCE_CACHE_THRESHOLD=0.92
  Fallback: CLAWQL_INFERENCE_FALLBACK_ENABLED=1, CLAWQL_INFERENCE_FALLBACK_FRUGAL=a,b
  Keys: per-team virtual API keys (see clawql-inference README)
  Env: OPENAI_API_KEY, ANTHROPIC_API_KEY, OLLAMA_BASE_URL, CLAWQL_INFERENCE_PORT

gateway (Managed Edge Gateway — /mcp + /v1 + memory):
  create          Materialize secure gateway (virtual key + policy); start process|local-docker
  status          Health + URLs for the active managed gateway
  destroy --yes   Stop processes/compose and remove ManagedGateway materials
  Flags: --profile process|local-docker --team NAME --port 8080 --no-start --json
  Docs: ${PRODUCT_LIVE_DOCS_ORIGIN}/getting-started/inference

streams (Ontologiql Streams — celld v0.4.0):
  celld install [--version v0.4.0]   Pin-install celld (CELLD_VERSION)
  celld dev [--project DIR] [--port N]   Local dev (default: docs/examples/streams-celld)
  celld deploy [--project DIR] --bucket s3://… [--endpoint URL] [--region auto]
  celld start --bucket s3://… [--listen HOST:PORT] [--advertise HOST:PORT]
  celld diagnose --bucket s3://…     Fleet lease + peer probes
  celld bundle-check [--project DIR] Enforce Worker bundle ≤ 64 MiB
  Docs: ${PRODUCT_LIVE_DOCS_ORIGIN}/learn/streams-getting-started

Docs: ${PRODUCT_LIVE_DOCS_ORIGIN}/agent-setup
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if ((argv.includes("--help") || argv.includes("-h")) && argv[0] !== "runner") {
    printHelp();
    return;
  }
  const { cmd, subcmd, flags, rest } = parse(argv);

  if (flags.version || cmd === "version") {
    try {
      const here = dirname(fileURLToPath(import.meta.url));
      const pkgPath = join(here, "..", "..", "package.json");
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
        version?: string;
        name?: string;
      };
      console.log(`${pkg.name ?? "clawql-mcp"} ${pkg.version ?? "unknown"}`);
    } catch {
      console.log("clawql-mcp unknown");
    }
    return;
  }

  if (cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "onboard") {
    const writeMcp = flags.skipMcpWrite ? false : parseWriteTarget(flags.writeMcp);
    const result = await runOnboard({
      yes: Boolean(flags.yes),
      interactive: Boolean(flags.interactive),
      fromEnv: typeof flags.fromEnv === "string" ? flags.fromEnv : undefined,
      pushVault: Boolean(flags.pushVault),
      home: typeof flags.home === "string" && flags.home ? flags.home : undefined,
      writeMcp,
      smoke: !flags.skipSmoke,
      json: Boolean(flags.json),
    });
    process.exitCode = onboardExitCode(result);
    return;
  }

  if (cmd === "init") {
    const result = await runInit({
      yes: Boolean(flags.yes),
      interactive: Boolean(flags.interactive),
      fromEnv: typeof flags.fromEnv === "string" ? flags.fromEnv : undefined,
      pushVault: Boolean(flags.pushVault),
      home: typeof flags.home === "string" && flags.home ? flags.home : undefined,
      writeMcp: parseWriteTarget(flags.writeMcp),
      networking: Boolean(flags.networking),
      offerDerp: Boolean(flags.offerDerp),
    });
    console.log("Ontologiql init complete\n");
    console.log(`  Home:     ${result.home}`);
    console.log(`  Memory:   ${result.home}/Memory/`);
    console.log(`  Secrets:  ${result.providersVault}`);
    console.log(`  Config:   ${result.envFile}`);
    if (result.providerKeys.length) {
      console.log(`  Keys:     ${result.providerKeys.join(", ")}`);
    }
    if (result.pushedToHashicorpVault) {
      console.log("  Vault:    synced to HashiCorp secret/clawql/providers");
    }
    console.log("\nNext:");
    console.log("  ontologiql doctor --smoke");
    console.log("  ontologiql mcp-config --write cursor");
    console.log("  Restart your MCP client after config changes.\n");
    return;
  }

  if (cmd === "doctor") {
    const report = await runDoctor(Boolean(flags.verbose), { smoke: Boolean(flags.smoke) });
    console.log(formatDoctorReport(report, Boolean(flags.verbose)));
    const failed = report.checks.some((c) => c.level === "fail");
    process.exitCode = failed ? 1 : 0;
    return;
  }

  if (cmd === "security") {
    if (subcmd === "inject") {
      process.exitCode = await runSecurityInject({
        mode: typeof flags.mode === "string" ? flags.mode : undefined,
        target: typeof flags.target === "string" ? flags.target : undefined,
        json: Boolean(flags.json),
      });
      return;
    }
    if (subcmd === "celld") {
      process.exitCode = await runSecurityCelld({ json: Boolean(flags.json) });
      return;
    }
    console.error("Usage: ontologiql security inject --mode direct|indirect|multistep [--json]");
    console.error("       ontologiql security celld [--json]");
    process.exitCode = 1;
    return;
  }

  if (cmd === "secrets") {
    if (subcmd === "list") {
      process.exitCode = await runSecretsList();
      return;
    }
    if (subcmd === "set") {
      process.exitCode = await runSecretsSet(rest);
      return;
    }
    console.error("Usage: ontologiql secrets list | ontologiql secrets set <provider> [value]");
    process.exitCode = 1;
    return;
  }

  if (cmd === "operator") {
    if (subcmd === "status") {
      process.exitCode = await runOperatorStatus();
      return;
    }
    console.error("Usage: ontologiql operator status");
    process.exitCode = 1;
    return;
  }

  if (cmd === "agent-chat-env") {
    const operationRaw = (subcmd ?? rest[0] ?? "").trim();
    const operation =
      operationRaw === "start-child"
        ? "start_child"
        : operationRaw === "prompt-child"
          ? "prompt_child"
          : operationRaw === "wait-child"
            ? "wait_child"
            : operationRaw;
    const timeoutRaw = typeof flags.timeoutMs === "string" ? Number(flags.timeoutMs) : undefined;
    process.exitCode = await runAgentChatEnvCli({
      operation,
      token:
        typeof flags.turnToken === "string"
          ? flags.turnToken
          : typeof flags.inviteToken === "string"
            ? flags.inviteToken
            : undefined,
      consoleUrl: typeof flags.consoleUrl === "string" ? flags.consoleUrl : undefined,
      childSessionId: typeof flags.childSessionId === "string" ? flags.childSessionId : undefined,
      prompt: typeof flags.prompt === "string" ? flags.prompt : undefined,
      timeoutMs: Number.isFinite(timeoutRaw) ? timeoutRaw : undefined,
      repository: typeof flags.repository === "string" ? flags.repository : undefined,
    });
    return;
  }

  if (cmd === "resume") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    const executionId = rest[0] ?? subcmd;
    process.exitCode = await runResume({
      executionId,
      decline: Boolean(flags.decline),
      home,
    });
    return;
  }

  if (cmd === "worm") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    if (subcmd === "repair-dialect") {
      process.exitCode = await runWormRepairDialect({
        home,
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
        sessionId: typeof flags.sessionId === "string" ? flags.sessionId : undefined,
        dryRun: Boolean(flags.dryRun),
        confirm: Boolean(flags.confirm),
      });
      return;
    }
    console.error(
      "Usage: ontologiql worm repair-dialect [--home <path>] [--reason <text>] [--session-id <id>] [--dry-run] [--confirm]"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "sources") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    if (subcmd === "list") {
      process.exitCode = await runSourcesList(home);
      return;
    }
    if (subcmd === "remove") {
      const id = rest[0];
      if (!id) {
        console.error("Usage: ontologiql sources remove <id>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runSourcesRemove(id, home);
      return;
    }
    if (subcmd === "add") {
      const url = rest[0];
      const argsList =
        typeof flags.args === "string" && flags.args
          ? flags.args
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      process.exitCode = await runSourcesAdd({
        url,
        name: typeof flags.name === "string" ? flags.name : undefined,
        kind: typeof flags.kind === "string" ? (flags.kind as never) : undefined,
        id: typeof flags.id === "string" ? flags.id : undefined,
        command: typeof flags.command === "string" ? flags.command : undefined,
        args: argsList,
        webmcpCdpUrl:
          typeof flags["webmcp-cdp-url"] === "string" ? flags["webmcp-cdp-url"] : undefined,
        webmcpReadyMs:
          typeof flags["webmcp-ready-ms"] === "string"
            ? Number.parseInt(flags["webmcp-ready-ms"], 10)
            : undefined,
        home,
      });
      return;
    }
    if (subcmd === "propose") {
      const url = rest[0];
      process.exitCode = await runSourcesPropose({
        url: url ?? "",
        name: typeof flags.name === "string" ? flags.name : undefined,
        kind: typeof flags.kind === "string" ? (flags.kind as never) : undefined,
        id: typeof flags.id === "string" ? flags.id : undefined,
        commit: Boolean(flags.commit),
        home,
      });
      return;
    }
    if (subcmd === "approve") {
      const id = rest[0];
      if (!id) {
        console.error("Usage: ontologiql sources approve <proposalId>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runSourcesApprove(id, home);
      return;
    }
    if (subcmd === "decline") {
      const id = rest[0];
      if (!id) {
        console.error("Usage: ontologiql sources decline <proposalId>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runSourcesDecline(id, home);
      return;
    }
    console.error(
      "Usage: ontologiql sources list | add <url> | propose <url> [--commit] | approve <psp_…> | decline <psp_…> | remove <id>"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "toolkit") {
    if (subcmd === "list") {
      process.exitCode = await runToolkitList();
      return;
    }
    if (subcmd === "show") {
      process.exitCode = await runToolkitShow(rest[0] ?? "");
      return;
    }
    console.error("Usage: ontologiql toolkit list | show <id>");
    process.exitCode = 1;
    return;
  }

  if (cmd === "sync") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    if (subcmd === "init") {
      process.exitCode = await runSyncInit({
        home,
        interactive: Boolean(flags.interactive),
        yes: Boolean(flags.yes),
        provider:
          typeof flags.provider === "string" && flags.provider
            ? (flags.provider as "r2" | "s3" | "gcs")
            : undefined,
        bucket: typeof flags.bucket === "string" ? flags.bucket : undefined,
        prefix: typeof flags.prefix === "string" ? flags.prefix : undefined,
      });
      return;
    }
    if (subcmd === "ensure") {
      process.exitCode = await runSyncEnsure({
        home,
        interactive: Boolean(flags.interactive),
        yes: Boolean(flags.yes),
        dryRun: Boolean(flags.dryRun),
        provider:
          typeof flags.provider === "string" && flags.provider
            ? (flags.provider as "r2" | "s3" | "gcs")
            : undefined,
        bucket: typeof flags.bucket === "string" ? flags.bucket : undefined,
        prefix: typeof flags.prefix === "string" ? flags.prefix : undefined,
        location: typeof flags.location === "string" ? flags.location : undefined,
      });
      return;
    }
    if (subcmd === "push") {
      process.exitCode = await runSyncPushCmd({
        dryRun: Boolean(flags.dryRun),
        force: Boolean(flags.force),
      });
      return;
    }
    if (subcmd === "pull") {
      process.exitCode = await runSyncPullCmd({
        dryRun: Boolean(flags.dryRun),
        force: Boolean(flags.force),
      });
      return;
    }
    if (subcmd === "status") {
      process.exitCode = await runSyncStatusCmd();
      return;
    }
    console.error("Usage: ontologiql sync init | ensure | push | pull | status");
    process.exitCode = 1;
    return;
  }

  if (cmd === "sandbox") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    if (subcmd === "init") {
      process.exitCode = await runSandboxInitCmd({
        home,
        allowedPath: typeof flags.path === "string" ? flags.path : undefined,
        workDir: process.cwd(),
        skipVerify: Boolean(flags.skipVerify),
      });
      return;
    }
    if (subcmd === "verify") {
      process.exitCode = await runSandboxVerifyCmd(home);
      return;
    }
    if (subcmd === "status") {
      process.exitCode = await runSandboxStatusCmd(home);
      return;
    }
    if (subcmd === "edit") {
      const harness = typeof flags.harness === "string" ? flags.harness : rest[0];
      if (!harness) {
        console.error("Usage: ontologiql sandbox edit --harness claude");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runSandboxEditCmd(harness, home);
      return;
    }
    console.error("Usage: ontologiql sandbox init | verify | status | edit --harness <name>");
    process.exitCode = 1;
    return;
  }

  if (cmd === "network") {
    const home = typeof flags.home === "string" && flags.home ? flags.home : undefined;
    if (subcmd === "init") {
      process.exitCode = await runNetworkInitCmd({
        home,
        offerSelfHostedDerp: Boolean(flags.offerDerp),
        yes: Boolean(flags.yes),
      });
      return;
    }
    if (subcmd === "verify") {
      process.exitCode = await runNetworkVerifyCmd(home);
      return;
    }
    if (subcmd === "status") {
      process.exitCode = await runNetworkStatusCmd(home);
      return;
    }
    console.error("Usage: ontologiql network init | verify | status");
    process.exitCode = 1;
    return;
  }

  if (cmd === "runner") {
    const { runRunnerCli } = await import("./runner-cli.js");
    process.exitCode = await runRunnerCli({ subcmd, rest, flags });
    return;
  }

  if (cmd === "inference") {
    const port =
      typeof flags.port === "string" && flags.port ? Number.parseInt(flags.port, 10) : undefined;
    const limit =
      typeof flags.limit === "string" && flags.limit ? Number.parseInt(flags.limit, 10) : undefined;
    const minScore =
      typeof flags.minScore === "string" && flags.minScore
        ? Number.parseFloat(flags.minScore)
        : undefined;
    const maxLatencyMs =
      typeof flags.maxLatencyMs === "string" && flags.maxLatencyMs
        ? Number.parseInt(flags.maxLatencyMs, 10)
        : undefined;
    const minTokenEfficiency =
      typeof flags.minTokenEfficiency === "string" && flags.minTokenEfficiency
        ? Number.parseFloat(flags.minTokenEfficiency)
        : undefined;
    const minSamples =
      typeof flags.minSamples === "string" && flags.minSamples
        ? Number.parseInt(flags.minSamples, 10)
        : undefined;
    const budgetUsd =
      typeof flags.budgetUsd === "string" && flags.budgetUsd
        ? Number.parseFloat(flags.budgetUsd)
        : undefined;
    const targetTier =
      typeof flags.targetTier === "string" &&
      (flags.targetTier === "frugal" ||
        flags.targetTier === "standard" ||
        flags.targetTier === "frontier")
        ? flags.targetTier
        : undefined;
    const finetuneProvider =
      typeof flags.provider === "string" &&
      (flags.provider === "openai" || flags.provider === "anthropic")
        ? flags.provider
        : undefined;
    const tier =
      typeof flags.tier === "string" &&
      (flags.tier === "frugal" || flags.tier === "standard" || flags.tier === "frontier")
        ? flags.tier
        : undefined;
    const verdict =
      typeof flags.verdict === "string" &&
      (flags.verdict === "passed" || flags.verdict === "failed" || flags.verdict === "none")
        ? flags.verdict
        : undefined;
    const format =
      typeof flags.format === "string" &&
      (flags.format === "openai-jsonl" ||
        flags.format === "anthropic-jsonl" ||
        flags.format === "raw-jsonl" ||
        flags.format === "sharegpt" ||
        flags.format === "portal-bundle")
        ? flags.format
        : undefined;
    const inferenceOpts: InferenceCliOptions = {
      port: Number.isFinite(port) ? port : undefined,
      model: typeof flags.model === "string" ? flags.model : undefined,
      provider: typeof flags.provider === "string" ? flags.provider : undefined,
      message: typeof flags.message === "string" ? flags.message : undefined,
      correlationId: typeof flags.correlationId === "string" ? flags.correlationId : undefined,
      since: typeof flags.since === "string" ? flags.since : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      groupBy:
        typeof flags.groupBy === "string" &&
        (flags.groupBy === "model" ||
          flags.groupBy === "provider" ||
          flags.groupBy === "tier" ||
          flags.groupBy === "team")
          ? flags.groupBy
          : undefined,
      json: Boolean(flags.json),
      output: typeof flags.output === "string" ? flags.output : undefined,
      format,
      verdict,
      minScore: Number.isFinite(minScore) ? minScore : undefined,
      dateFrom: typeof flags.dateFrom === "string" ? flags.dateFrom : undefined,
      dateTo: typeof flags.dateTo === "string" ? flags.dateTo : undefined,
      maxLatencyMs: Number.isFinite(maxLatencyMs) ? maxLatencyMs : undefined,
      minTokenEfficiency: Number.isFinite(minTokenEfficiency) ? minTokenEfficiency : undefined,
      excludeCacheHits: Boolean(flags.excludeCacheHits),
      noPiiScrub: Boolean(flags.noPiiScrub),
      writeManifest: flags.writeManifest === false ? false : undefined,
      dataset: typeof flags.dataset === "string" ? flags.dataset : undefined,
      manifest: typeof flags.manifest === "string" ? flags.manifest : undefined,
      baseModel: typeof flags.baseModel === "string" ? flags.baseModel : undefined,
      finetuneProvider,
      registerAs: typeof flags.registerAs === "string" ? flags.registerAs : undefined,
      jobId: typeof flags.jobId === "string" ? flags.jobId : undefined,
      tier,
      alias: typeof flags.alias === "string" ? flags.alias : undefined,
      schedule: typeof flags.schedule === "string" ? flags.schedule : undefined,
      minSamples: Number.isFinite(minSamples) ? minSamples : undefined,
      targetTier,
      evaluateBeforePromote: Boolean(flags.evaluateBeforePromote),
      outputDir: typeof flags.outputDir === "string" ? flags.outputDir : undefined,
      team: typeof flags.team === "string" ? flags.team : undefined,
      budgetUsd: Number.isFinite(budgetUsd) ? budgetUsd : undefined,
      rateLimit: typeof flags.rateLimit === "string" ? flags.rateLimit : undefined,
      keyId: typeof flags.id === "string" ? flags.id : undefined,
      okfVerified: typeof flags.okfVerified === "string" ? flags.okfVerified : undefined,
      okfStatus: typeof flags.okfStatus === "string" ? flags.okfStatus : undefined,
      vaultRef: typeof flags.vaultRef === "string" ? flags.vaultRef : undefined,
      vaultPath: typeof flags.vault === "string" ? flags.vault : undefined,
      bundle: typeof flags.bundle === "string" ? flags.bundle : undefined,
      targetModel: typeof flags.targetModel === "string" ? flags.targetModel : undefined,
      dryRun: Boolean(flags.dryRun),
    };
    if (subcmd === "local-setup") {
      process.exitCode = await runInferenceLocalSetupCmd(inferenceOpts);
      return;
    }
    if (subcmd === "serve") {
      process.exitCode = await runInferenceServeCmd(inferenceOpts);
      return;
    }
    if (subcmd === "complete") {
      process.exitCode = await runInferenceCompleteCmd(inferenceOpts);
      return;
    }
    if (subcmd === "logs") {
      process.exitCode = await runInferenceLogsCmd(inferenceOpts);
      return;
    }
    if (subcmd === "trace") {
      process.exitCode = await runInferenceTraceCmd(inferenceOpts);
      return;
    }
    if (subcmd === "spend") {
      process.exitCode = await runInferenceSpendCmd(inferenceOpts);
      return;
    }
    if (subcmd === "export") {
      process.exitCode = await runInferenceExportCmd(inferenceOpts);
      return;
    }
    if (subcmd === "finetune") {
      const finetuneAction = rest[0];
      if (finetuneAction === "status") {
        process.exitCode = await runInferenceFinetuneStatusCmd(inferenceOpts);
        return;
      }
      if (finetuneAction === "register") {
        process.exitCode = await runInferenceFinetuneRegisterCmd(inferenceOpts);
        return;
      }
      if (finetuneAction === "refit") {
        process.exitCode = await runInferenceFinetuneRefitCmd(inferenceOpts);
        return;
      }
      process.exitCode = await runInferenceFinetuneCmd(inferenceOpts);
      return;
    }
    if (subcmd === "escalation") {
      const escalationAction = rest[0];
      if (escalationAction === "set-tier") {
        process.exitCode = await runInferenceEscalationSetTierCmd(inferenceOpts);
        return;
      }
      process.exitCode = await runInferenceEscalationShowCmd(inferenceOpts);
      return;
    }
    if (subcmd === "pipeline") {
      const pipelineAction = rest[0];
      if (pipelineAction === "status") {
        process.exitCode = await runInferencePipelineStatusCmd(inferenceOpts);
        return;
      }
      if (pipelineAction === "disable") {
        process.exitCode = await runInferencePipelineDisableCmd(inferenceOpts);
        return;
      }
      if (pipelineAction === "run") {
        process.exitCode = await runInferencePipelineRunCmd(inferenceOpts);
        return;
      }
      if (pipelineAction === "worker") {
        process.exitCode = await runInferencePipelineWorkerCmd(inferenceOpts);
        return;
      }
      process.exitCode = await runInferencePipelineEnableCmd(inferenceOpts);
      return;
    }
    if (subcmd === "cache") {
      process.exitCode = await runInferenceCacheStatusCmd(inferenceOpts);
      return;
    }
    if (subcmd === "fallback") {
      process.exitCode = await runInferenceFallbackShowCmd(inferenceOpts);
      return;
    }
    if (subcmd === "policy") {
      process.exitCode = await runInferencePolicyShowCmd(inferenceOpts);
      return;
    }
    if (subcmd === "keys") {
      const keysAction = rest[0];
      if (keysAction === "create") {
        process.exitCode = await runInferenceKeysCreateCmd(inferenceOpts);
        return;
      }
      if (keysAction === "list") {
        process.exitCode = await runInferenceKeysListCmd(inferenceOpts);
        return;
      }
      if (keysAction === "revoke") {
        process.exitCode = await runInferenceKeysRevokeCmd(inferenceOpts);
        return;
      }
      console.error(
        "Usage: ontologiql inference keys create --team <name> | list | revoke --id <vk_...>"
      );
      process.exitCode = 1;
      return;
    }
    console.error(
      "Usage: ontologiql inference local-setup [--dry-run] | serve | complete | logs | trace | spend | export | finetune | escalation | pipeline | cache | fallback | keys | policy"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "gateway") {
    const port =
      typeof flags.port === "string" && flags.port ? Number.parseInt(flags.port, 10) : undefined;
    const budgetUsd =
      typeof flags.budgetUsd === "string" && flags.budgetUsd
        ? Number.parseFloat(flags.budgetUsd)
        : undefined;
    const profileRaw = typeof flags.profile === "string" ? flags.profile.trim() : "";
    const profile =
      profileRaw === "local-docker" || profileRaw === "process"
        ? (profileRaw as "process" | "local-docker")
        : undefined;
    const opts: {
      profile?: "process" | "local-docker";
      team?: string;
      port?: number;
      home?: string;
      noStart: boolean;
      yes: boolean;
      json: boolean;
      label?: string;
      budgetUsd?: number;
      rateLimit?: string;
    } = {
      profile,
      team: typeof flags.team === "string" ? flags.team : undefined,
      port,
      home: typeof flags.home === "string" && flags.home ? flags.home : undefined,
      noStart: Boolean(flags.noStart),
      yes: Boolean(flags.yes),
      json: Boolean(flags.json),
      label: typeof flags.name === "string" ? flags.name : undefined,
      budgetUsd,
      rateLimit: typeof flags.rateLimit === "string" ? flags.rateLimit : undefined,
    };
    if (subcmd === "create") {
      process.exitCode = await runGatewayCreate(opts);
      return;
    }
    if (subcmd === "status") {
      process.exitCode = await runGatewayStatus(opts);
      return;
    }
    if (subcmd === "destroy") {
      process.exitCode = await runGatewayDestroy(opts);
      return;
    }
    console.error("Usage: ontologiql gateway create | status | destroy --yes");
    process.exitCode = 1;
    return;
  }

  if (cmd === "streams") {
    const celldOpts = {
      version: typeof flags.version === "string" ? flags.version : undefined,
      project: typeof flags.project === "string" ? flags.project : undefined,
      bucket: typeof flags.bucket === "string" ? flags.bucket : undefined,
      endpoint: typeof flags.endpoint === "string" ? flags.endpoint : undefined,
      region: typeof flags.region === "string" ? flags.region : undefined,
      listen: typeof flags.listen === "string" ? flags.listen : undefined,
      advertise: typeof flags.advertise === "string" ? flags.advertise : undefined,
      internalListen: typeof flags.internalListen === "string" ? flags.internalListen : undefined,
      json: Boolean(flags.json),
      port:
        typeof flags.port === "string" && flags.port ? Number.parseInt(flags.port, 10) : undefined,
    };
    if (subcmd === "celld") {
      const action = rest[0];
      if (action === "install") {
        process.exitCode = await runStreamsCelldInstall(celldOpts);
        return;
      }
      if (action === "dev") {
        process.exitCode = await runStreamsCelldDev(celldOpts);
        return;
      }
      if (action === "deploy") {
        process.exitCode = await runStreamsCelldDeploy(celldOpts);
        return;
      }
      if (action === "start") {
        process.exitCode = await runStreamsCelldStart(celldOpts);
        return;
      }
      if (action === "diagnose") {
        process.exitCode = await runStreamsCelldDiagnose(celldOpts);
        return;
      }
      if (action === "bundle-check") {
        process.exitCode = await runStreamsCelldBundleCheck(celldOpts);
        return;
      }
      console.error(
        "Usage: ontologiql streams celld install | dev | deploy | start | diagnose | bundle-check"
      );
      process.exitCode = 1;
      return;
    }
    console.error("Usage: ontologiql streams celld <subcommand>");
    process.exitCode = 1;
    return;
  }

  if (cmd === "payments") {
    const amount =
      typeof flags.amount === "string" && flags.amount
        ? Number.parseFloat(flags.amount)
        : undefined;
    const price =
      typeof flags.price === "string" && flags.price ? Number.parseFloat(flags.price) : undefined;
    const value =
      typeof flags.value === "string" && flags.value ? Number.parseFloat(flags.value) : undefined;
    const limit =
      typeof flags.limit === "string" && flags.limit ? Number.parseInt(flags.limit, 10) : undefined;
    const allowance =
      typeof flags.allowance === "string" && flags.allowance
        ? Number.parseFloat(flags.allowance)
        : undefined;
    const maxTx =
      typeof flags.maxTx === "string" && flags.maxTx ? Number.parseFloat(flags.maxTx) : undefined;
    const paymentsOpts: PaymentsCliOptions = {
      tier: typeof flags.tier === "string" ? flags.tier : undefined,
      month: typeof flags.month === "string" ? flags.month : undefined,
      groupBy:
        typeof flags.groupBy === "string" &&
        (flags.groupBy === "provider" || flags.groupBy === "tenant" || flags.groupBy === "plan")
          ? flags.groupBy
          : undefined,
      correlationId: typeof flags.correlationId === "string" ? flags.correlationId : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      activityFilter:
        typeof flags.filter === "string" &&
        ["all", "transfers", "requests", "money", "ledger"].includes(flags.filter)
          ? (flags.filter as "all" | "transfers" | "requests" | "money" | "ledger")
          : undefined,
      json: Boolean(flags.json),
      email: typeof flags.email === "string" ? flags.email : undefined,
      name: typeof flags.name === "string" ? flags.name : undefined,
      orgName: typeof flags.orgName === "string" ? flags.orgName : undefined,
      successUrl: typeof flags.successUrl === "string" ? flags.successUrl : undefined,
      cancelUrl: typeof flags.cancelUrl === "string" ? flags.cancelUrl : undefined,
      customer: typeof flags.customer === "string" ? flags.customer : undefined,
      plan: typeof flags.plan === "string" ? flags.plan : undefined,
      amount: Number.isFinite(amount) ? amount : undefined,
      address: typeof flags.address === "string" ? flags.address : undefined,
      asset: typeof flags.asset === "string" && flags.asset === "USDC" ? "USDC" : undefined,
      resource: typeof flags.resource === "string" ? flags.resource : undefined,
      tool: typeof flags.tool === "string" ? flags.tool : undefined,
      price: Number.isFinite(price) ? price : undefined,
      txHash: typeof flags.txHash === "string" ? flags.txHash : undefined,
      signature: typeof flags.signature === "string" ? flags.signature : undefined,
      payer: typeof flags.payer === "string" ? flags.payer : undefined,
      date: typeof flags.date === "string" ? flags.date : undefined,
      tenantId: typeof flags.tenantId === "string" ? flags.tenantId : undefined,
      principal: typeof flags.principal === "string" ? flags.principal : undefined,
      accountId: typeof flags.accountId === "string" ? flags.accountId : undefined,
      publishableKey: typeof flags.publishableKey === "string" ? flags.publishableKey : undefined,
      webhookSecret: typeof flags.webhookSecret === "string" ? flags.webhookSecret : undefined,
      facilitatorUrl: typeof flags.facilitatorUrl === "string" ? flags.facilitatorUrl : undefined,
      payloadPath: typeof flags.payloadPath === "string" ? flags.payloadPath : undefined,
      process: Boolean(flags.process),
      eventName: typeof flags.eventName === "string" ? flags.eventName : undefined,
      identifier: typeof flags.identifier === "string" ? flags.identifier : undefined,
      value: Number.isFinite(value) ? value : undefined,
      destination:
        typeof flags.destination === "string" &&
        (flags.destination === "bank" || flags.destination === "usdc")
          ? flags.destination
          : undefined,
      creatorId: typeof flags.creatorId === "string" ? flags.creatorId : undefined,
      wallet: typeof flags.wallet === "string" ? flags.wallet : undefined,
      method:
        typeof flags.method === "string" && (flags.method === "bank" || flags.method === "usdc")
          ? flags.method
          : undefined,
      country: typeof flags.country === "string" ? flags.country : undefined,
      returnUrl: typeof flags.returnUrl === "string" ? flags.returnUrl : undefined,
      refreshUrl: typeof flags.refreshUrl === "string" ? flags.refreshUrl : undefined,
      userId: typeof flags.userId === "string" ? flags.userId : undefined,
      agentId: typeof flags.agentId === "string" ? flags.agentId : undefined,
      showSecrets: Boolean(flags.showSecrets),
      allowanceUsd: Number.isFinite(allowance) ? allowance : undefined,
      maxTxUsd: Number.isFinite(maxTx) ? maxTx : undefined,
      walletId: typeof flags.walletId === "string" ? flags.walletId : undefined,
      handle: typeof flags.handle === "string" ? flags.handle : undefined,
      merchants:
        typeof flags.merchant === "string" && flags.merchant
          ? flags.merchant
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
      vendorIds:
        typeof flags.vendorIds === "string" && flags.vendorIds
          ? flags.vendorIds
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
      interval:
        typeof flags.interval === "string" &&
        ["DAILY", "WEEKLY", "MONTHLY", "TOTAL", "ANNUAL"].includes(flags.interval)
          ? (flags.interval as PaymentsCliOptions["interval"])
          : undefined,
      provider:
        typeof flags.provider === "string" &&
        (flags.provider === "moonpay" || flags.provider === "transak")
          ? flags.provider
          : undefined,
      paymentMethodId:
        typeof flags.paymentMethodId === "string" ? flags.paymentMethodId : undefined,
      actionId: typeof flags.actionId === "string" ? flags.actionId : undefined,
      outcome: typeof flags.outcome === "string" ? flags.outcome : undefined,
      payoutId: typeof flags.payoutId === "string" ? flags.payoutId : undefined,
      balanceTaken: typeof flags.balanceTaken === "string" ? flags.balanceTaken : undefined,
      code: typeof flags.code === "string" ? flags.code : undefined,
      reason:
        typeof flags.reason === "string" &&
        ["sgdop_recruit", "diversity_dividend", "task_bounty", "manual"].includes(flags.reason)
          ? (flags.reason as PaymentsCliOptions["reason"])
          : undefined,
      recruitmentId: typeof flags.recruitmentId === "string" ? flags.recruitmentId : undefined,
      source:
        typeof flags.source === "string" && (flags.source === "credits" || flags.source === "funds")
          ? flags.source
          : undefined,
      assetKind:
        typeof flags.asset === "string" && (flags.asset === "credits" || flags.asset === "funds")
          ? flags.asset
          : undefined,
      confirm: Boolean(flags.confirm),
      dateFrom: typeof flags.dateFrom === "string" ? flags.dateFrom : undefined,
      dateTo: typeof flags.dateTo === "string" ? flags.dateTo : undefined,
      format: typeof flags.format === "string" ? flags.format : undefined,
      output: typeof flags.output === "string" ? flags.output : undefined,
      skipVerify: Boolean(flags.skipVerify),
      taxYear:
        typeof flags.taxYear === "string" && flags.taxYear
          ? Number.parseInt(flags.taxYear, 10)
          : undefined,
      partyId: typeof flags.partyId === "string" ? flags.partyId : undefined,
      taxForm: typeof flags.taxForm === "string" ? flags.taxForm : undefined,
      collected: Boolean(flags.collected),
      taxProfileRef: typeof flags.taxProfileRef === "string" ? flags.taxProfileRef : undefined,
      toTenantId: typeof flags.toTenantId === "string" ? flags.toTenantId : undefined,
      fromTenantId: typeof flags.fromTenantId === "string" ? flags.fromTenantId : undefined,
      toHandle: typeof flags.toHandle === "string" ? flags.toHandle : undefined,
      directoryEmail: typeof flags.email === "string" ? flags.email : undefined,
      payTo: typeof flags.payTo === "string" ? flags.payTo : undefined,
      displayName:
        typeof flags.displayName === "string"
          ? flags.displayName
          : typeof flags.name === "string"
            ? flags.name
            : undefined,
      requestId: typeof flags.requestId === "string" ? flags.requestId : undefined,
      inviteToken: typeof flags.inviteToken === "string" ? flags.inviteToken : undefined,
      requestRole:
        typeof flags.requestRole === "string" &&
        (flags.requestRole === "requester" ||
          flags.requestRole === "payer" ||
          flags.requestRole === "any")
          ? flags.requestRole
          : undefined,
      allocationRoleId:
        typeof flags.allocationRoleId === "string"
          ? flags.allocationRoleId
          : typeof flags.requestRole === "string" &&
              !["requester", "payer", "any"].includes(flags.requestRole)
            ? flags.requestRole
            : undefined,
      orgId: typeof flags.orgId === "string" ? flags.orgId : undefined,
      actorTenantId: typeof flags.actorTenantId === "string" ? flags.actorTenantId : undefined,
      memberTenantId: typeof flags.memberTenantId === "string" ? flags.memberTenantId : undefined,
      domains: typeof flags.domains === "string" ? flags.domains : undefined,
      prometheus: Boolean(flags.prometheus),
      includeWorm: Boolean(flags.includeWorm),
      billingMode: typeof flags.billingMode === "string" ? flags.billingMode : undefined,
      createdVia: typeof flags.createdVia === "string" ? flags.createdVia : undefined,
      memberEmails: typeof flags.memberEmails === "string" ? flags.memberEmails : undefined,
      stripeCustomerId:
        typeof flags.stripeCustomerId === "string" ? flags.stripeCustomerId : undefined,
      stripeSubscriptionId:
        typeof flags.stripeSubscriptionId === "string" ? flags.stripeSubscriptionId : undefined,
      overageUnits:
        typeof flags.overageUnits === "string" && flags.overageUnits
          ? Number.parseFloat(flags.overageUnits)
          : undefined,
      requestStatus: typeof flags.requestStatus === "string" ? flags.requestStatus : undefined,
      idempotencyKey: typeof flags.idempotencyKey === "string" ? flags.idempotencyKey : undefined,
      note: typeof flags.note === "string" ? flags.note : undefined,
      totp: typeof flags.totp === "string" ? flags.totp : undefined,
      direct: Boolean(flags.direct),
      parseDeepLink: typeof flags.parseDeepLink === "string" ? flags.parseDeepLink : undefined,
      out: typeof flags.out === "string" ? flags.out : undefined,
      phone: typeof flags.phone === "string" ? flags.phone : undefined,
      phoneVerified: Boolean(flags.phoneVerified),
      contactId: typeof flags.contactId === "string" ? flags.contactId : undefined,
      label: typeof flags.label === "string" ? flags.label : undefined,
      sendEmail: Boolean(flags.sendEmail),
      emailDryRun: Boolean(flags.emailDryRun),
      dryRun: Boolean(flags.dryRun),
      noTopUps: Boolean(flags.noTopUps),
      noMeter: Boolean(flags.noMeter),
    };

    if (subcmd === "plan") {
      const action = rest[0];
      if (action === "upgrade") {
        process.exitCode = await runPaymentsPlanUpgradeCmd(paymentsOpts);
        return;
      }
      process.exitCode = await runPaymentsPlanShowCmd(paymentsOpts);
      return;
    }
    if (subcmd === "usage") {
      process.exitCode = await runPaymentsUsageReportCmd(paymentsOpts);
      return;
    }
    if (subcmd === "spend") {
      process.exitCode = await runPaymentsSpendReportCmd(paymentsOpts);
      return;
    }
    if (subcmd === "accounting") {
      const action = rest[0];
      if (action === "export") {
        process.exitCode = await runPaymentsAccountingExportCmd(paymentsOpts);
        return;
      }
      if (action === "tax-evidence") {
        process.exitCode = await runPaymentsTaxEvidenceCmd(paymentsOpts);
        return;
      }
      console.error("Usage: ontologiql payments accounting export | tax-evidence");
      process.exitCode = 1;
      return;
    }
    if (subcmd === "tax-profile") {
      const action = rest[0];
      if (action === "set") {
        process.exitCode = await runPaymentsTaxProfileSetCmd(paymentsOpts);
        return;
      }
      if (action === "show" || action === undefined) {
        process.exitCode = await runPaymentsTaxProfileShowCmd(paymentsOpts);
        return;
      }
      console.error("Usage: ontologiql payments tax-profile set | show");
      process.exitCode = 1;
      return;
    }
    if (subcmd === "audit") {
      if (rest[0] === "verify") {
        process.exitCode = await runPaymentsAuditVerifyCmd(paymentsOpts);
        return;
      }
      process.exitCode = await runPaymentsAuditCmd(paymentsOpts);
      return;
    }
    if (subcmd === "stripe") {
      const stripeAction = rest[0];
      if (stripeAction === "setup") {
        process.exitCode = await runPaymentsStripeSetupCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "customer" && rest[1] === "create") {
        process.exitCode = await runPaymentsStripeCustomerCreateCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "subscription" && rest[1] === "create") {
        process.exitCode = await runPaymentsStripeSubscriptionCreateCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "invoice" && rest[1] === "create") {
        process.exitCode = await runPaymentsStripeInvoiceCreateCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "webhook" && rest[1] === "listen") {
        process.exitCode = await runPaymentsStripeWebhookListenCmd();
        return;
      }
      if (stripeAction === "webhook" && rest[1] === "verify") {
        process.exitCode = await runPaymentsStripeWebhookVerifyCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "webhook" && rest[1] === "list") {
        process.exitCode = await runPaymentsStripeWebhookListCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "webhook" && rest[1] === "retry") {
        process.exitCode = await runPaymentsStripeWebhookRetryCmd({
          ...paymentsOpts,
          eventId: rest[2],
        });
        return;
      }
      if (stripeAction === "webhook" && rest[1] === "dismiss") {
        process.exitCode = await runPaymentsStripeWebhookDismissCmd({
          ...paymentsOpts,
          eventId: rest[2],
        });
        return;
      }
      if (stripeAction === "meter" && rest[1] === "report") {
        process.exitCode = await runPaymentsStripeMeterReportCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "catalog" && (rest[1] === "ensure" || rest[1] === undefined)) {
        process.exitCode = await runPaymentsStripeCatalogEnsureCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "catalog" && rest[1] === "validate") {
        process.exitCode = await runPaymentsStripeCatalogValidateCmd(paymentsOpts);
        return;
      }
      if (stripeAction === "checkout" && rest[1] === "create") {
        process.exitCode = await runPaymentsStripeCheckoutCreateCmd(paymentsOpts);
        return;
      }
      console.error(
        'Usage: ontologiql payments stripe setup | customer create | subscription create | invoice create | meter report | catalog ensure|validate | checkout create | webhook listen | webhook verify | webhook list | webhook retry <eventId> | webhook dismiss <eventId> --reason "..."'
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "approve") {
      process.exitCode = await runPaymentsOutboundApproveCmd({
        ...paymentsOpts,
        quoteDigest: rest[0],
      });
      return;
    }
    if (subcmd === "operator-key") {
      if (rest[0] === "generate") {
        process.exitCode = await runPaymentsOperatorKeyGenerateCmd(paymentsOpts);
        return;
      }
      console.error("Usage: ontologiql payments operator-key generate [--json]");
      process.exitCode = 1;
      return;
    }
    if (subcmd === "x402") {
      const x402Action = rest[0];
      if (x402Action === "wallet" && rest[1] === "setup") {
        process.exitCode = await runPaymentsX402WalletSetupCmd(paymentsOpts);
        return;
      }
      if (x402Action === "gate") {
        if (rest[1] === "list") {
          process.exitCode = await runPaymentsX402GateListCmd(paymentsOpts);
          return;
        }
        process.exitCode = await runPaymentsX402GateCmd(paymentsOpts);
        return;
      }
      if (x402Action === "verify") {
        process.exitCode = await runPaymentsX402VerifyCmd(paymentsOpts);
        return;
      }
      if (x402Action === "reconcile") {
        process.exitCode = await runPaymentsX402ReconcileCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments x402 wallet setup | gate | gate list | verify | reconcile"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "payout") {
      const action = rest[0];
      if (action === "connect" && rest[1] === "create") {
        process.exitCode = await runPaymentsPayoutConnectCreateCmd(paymentsOpts);
        return;
      }
      if (action === "connect" && rest[1] === "link") {
        process.exitCode = await runPaymentsPayoutConnectLinkCmd(paymentsOpts);
        return;
      }
      if (action === "create") {
        process.exitCode = await runPaymentsPayoutCreateCmd(paymentsOpts);
        return;
      }
      if (action === "prefer") {
        process.exitCode = await runPaymentsPayoutPreferCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments payout connect create | connect link | create | prefer"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "ramp") {
      const action = rest[0];
      if (action === "fund" && rest[1] === "create") {
        process.exitCode = await runPaymentsRampFundCreateCmd(paymentsOpts);
        return;
      }
      if (action === "card" && rest[1] === "issue") {
        process.exitCode = await runPaymentsRampCardIssueCmd(paymentsOpts);
        return;
      }
      if (action === "agent-card" && rest[1] === "issue") {
        process.exitCode = await runPaymentsRampAgentCardIssueCmd(paymentsOpts);
        return;
      }
      console.error("Usage: ontologiql payments ramp fund create | card issue | agent-card issue");
      process.exitCode = 1;
      return;
    }
    if (subcmd === "cloudflare-wallet" || subcmd === "cfw") {
      if (rest[0] === "handle" && rest[1] === "resolve") {
        process.exitCode = await runPaymentsCfwHandleResolveCmd(paymentsOpts);
        return;
      }
      if (rest[0] === "virtual-wallet" && rest[1] === "create") {
        process.exitCode = await runPaymentsCfwWalletCreateCmd(paymentsOpts);
        return;
      }
      if (rest[0] === "virtual-wallet" && rest[1] === "status") {
        process.exitCode = await runPaymentsCfwWalletStatusCmd(paymentsOpts);
        return;
      }
      if (rest[0] === "virtual-wallet" && rest[1] === "revoke") {
        process.exitCode = await runPaymentsCfwWalletRevokeCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments cloudflare-wallet handle resolve | virtual-wallet create|status|revoke"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "offramp") {
      if (rest[0] === "session") {
        process.exitCode = await runPaymentsOfframpSessionCmd(paymentsOpts);
        return;
      }
      if (rest[0] === "webhook") {
        process.exitCode = await runPaymentsOfframpWebhookCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments offramp session | webhook --provider moonpay|transak --payload FILE [--signature …] [--process]"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "credits") {
      const creditsAction = rest[0] ?? "show";
      if (creditsAction === "show") {
        process.exitCode = await runPaymentsCreditsShowCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "bank-link") {
        process.exitCode = await runPaymentsCreditsBankLinkCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "topup") {
        process.exitCode = await runPaymentsCreditsTopupCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "transfer") {
        process.exitCode = await runPaymentsCreditsTransferCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "pay") {
        process.exitCode = await runPaymentsCreditsPayCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "activity") {
        process.exitCode = await runPaymentsCreditsActivityCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "link") {
        process.exitCode = await runPaymentsCreditsLinkCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "qr") {
        process.exitCode = await runPaymentsCreditsQrCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "request" || creditsAction === "invoice") {
        const known = new Set([
          "create",
          "list",
          "show",
          "accept",
          "decline",
          "cancel",
          "claim-invite",
          "send-invite",
        ]);
        const action = rest[1] && known.has(rest[1]) ? rest[1] : "create";
        if (action === "list") {
          process.exitCode = await runPaymentsCreditsRequestListCmd(paymentsOpts);
          return;
        }
        if (action === "show") {
          process.exitCode = await runPaymentsCreditsRequestShowCmd(paymentsOpts);
          return;
        }
        if (action === "claim-invite") {
          process.exitCode = await runPaymentsCreditsRequestClaimInviteCmd(paymentsOpts);
          return;
        }
        if (action === "send-invite") {
          process.exitCode = await runPaymentsCreditsRequestSendInviteCmd(paymentsOpts);
          return;
        }
        if (action === "accept") {
          process.exitCode = await runPaymentsCreditsRequestAcceptCmd(paymentsOpts);
          return;
        }
        if (action === "decline") {
          process.exitCode = await runPaymentsCreditsRequestDeclineCmd(paymentsOpts);
          return;
        }
        if (action === "cancel") {
          process.exitCode = await runPaymentsCreditsRequestCancelCmd(paymentsOpts);
          return;
        }
        process.exitCode =
          creditsAction === "invoice"
            ? await runPaymentsCreditsInvoiceCmd(paymentsOpts)
            : await runPaymentsCreditsRequestCreateCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "directory") {
        const dirAction = rest[1] ?? "list";
        if (dirAction === "claim") {
          process.exitCode = await runPaymentsCreditsDirectoryClaimCmd(paymentsOpts);
          return;
        }
        if (dirAction === "show") {
          process.exitCode = await runPaymentsCreditsDirectoryShowCmd(paymentsOpts);
          return;
        }
        if (dirAction === "release") {
          process.exitCode = await runPaymentsCreditsDirectoryReleaseCmd(paymentsOpts);
          return;
        }
        process.exitCode = await runPaymentsCreditsDirectoryListCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "contacts" || creditsAction === "contact") {
        const action = rest[1] ?? "list";
        if (action === "add") {
          process.exitCode = await runPaymentsCreditsContactsAddCmd(paymentsOpts);
          return;
        }
        if (action === "show") {
          process.exitCode = await runPaymentsCreditsContactsShowCmd(paymentsOpts);
          return;
        }
        if (action === "remove" || action === "rm" || action === "delete") {
          process.exitCode = await runPaymentsCreditsContactsRemoveCmd(paymentsOpts);
          return;
        }
        process.exitCode = await runPaymentsCreditsContactsListCmd(paymentsOpts);
        return;
      }
      if (creditsAction === "step-up") {
        const step = rest[1] ?? "show";
        if (step === "enroll") {
          process.exitCode = await runPaymentsCreditsStepUpEnrollCmd(paymentsOpts);
          return;
        }
        process.exitCode = await runPaymentsCreditsStepUpShowCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments credits show | bank-link | topup | pay | link | qr | activity | transfer | request|invoice | directory | contacts | step-up"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "org") {
      const action = rest[0] ?? "show";
      if (action === "create") {
        process.exitCode = await runPaymentsOrgCreateCmd(paymentsOpts);
        return;
      }
      if (action === "provision") {
        process.exitCode = await runPaymentsOrgProvisionCmd(paymentsOpts);
        return;
      }
      if (action === "report-usage") {
        process.exitCode = await runPaymentsOrgReportUsageCmd(paymentsOpts);
        return;
      }
      if (action === "show") {
        process.exitCode = await runPaymentsOrgShowCmd(paymentsOpts);
        return;
      }
      if (action === "sso") {
        process.exitCode = await runPaymentsOrgSsoCmd(paymentsOpts);
        return;
      }
      if (action === "invite") {
        process.exitCode = await runPaymentsOrgInviteCmd(paymentsOpts);
        return;
      }
      if (action === "members" || action === "users") {
        process.exitCode = await runPaymentsOrgMembersCmd(paymentsOpts);
        return;
      }
      if (action === "suspend") {
        process.exitCode = await runPaymentsOrgSuspendCmd(paymentsOpts);
        return;
      }
      if (action === "remove" || action === "rm") {
        process.exitCode = await runPaymentsOrgRemoveCmd(paymentsOpts);
        return;
      }
      if (action === "allocate") {
        process.exitCode = await runPaymentsOrgAllocateCmd(paymentsOpts);
        return;
      }
      if (action === "distribute") {
        process.exitCode = await runPaymentsOrgDistributeCmd(paymentsOpts);
        return;
      }
      if (action === "spend" || action === "billing") {
        process.exitCode = await runPaymentsOrgSpendCmd(paymentsOpts);
        return;
      }
      console.error(
        "Usage: ontologiql payments org create|provision|report-usage|show|sso|invite|members|spend|allocate|distribute|suspend|remove"
      );
      process.exitCode = 1;
      return;
    }
    if (subcmd === "compensation") {
      const action = rest[0];
      if (action === "balance") {
        process.exitCode = await runPaymentsCompensationBalanceCmd(paymentsOpts);
        return;
      }
      if (action === "deposit") {
        process.exitCode = await runPaymentsCompensationDepositCmd(paymentsOpts);
        return;
      }
      if (action === "cashout") {
        process.exitCode = await runPaymentsCompensationCashoutCmd(paymentsOpts);
        return;
      }
      if (action === "approve") {
        process.exitCode = await runPaymentsCompensationApproveCmd(paymentsOpts);
        return;
      }
      if (action === "confirm") {
        process.exitCode = await runPaymentsCompensationConfirmCmd(paymentsOpts);
        return;
      }
      if (action === "cancel") {
        process.exitCode = await runPaymentsCompensationCancelCmd(paymentsOpts);
        return;
      }
      if (action === "settle") {
        process.exitCode = await runPaymentsCompensationSettleCmd({
          ...paymentsOpts,
          // paymentsOpts.reason only has the fixed reasons of a deposit.
          reasonText: typeof flags.reason === "string" ? flags.reason : undefined,
        });
        return;
      }
      console.error(
        "Usage: ontologiql payments compensation balance|deposit|cashout|approve|confirm|cancel|settle"
      );
      process.exitCode = 1;
      return;
    }
    console.error(
      "Usage: ontologiql payments plan | usage | spend | audit | stripe | approve | operator-key | x402 | payout | ramp | cloudflare-wallet | offramp | credits | org | compensation"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "release") {
    const releaseOpts = {
      root: typeof flags.home === "string" && flags.home ? flags.home : undefined,
      tag: typeof flags.tag === "string" && flags.tag ? flags.tag : undefined,
      sbom: typeof flags.sbom === "string" ? flags.sbom : undefined,
      npmTgz: typeof flags.npmTgz === "string" ? flags.npmTgz : undefined,
      imageDigests:
        typeof flags.imageDigest === "string" && flags.imageDigest
          ? parseImageDigestFlags(flags.imageDigest.split(","))
          : undefined,
      github: Boolean(flags.github),
      noCopy: Boolean(flags.noCopy),
      json: Boolean(flags.json),
      stageIpfs: Boolean(flags.stageIpfs),
      permanent: Boolean(flags.permanent),
      encrypt: Boolean(flags.encrypt),
      dryRun: Boolean(flags.dryRun),
      price: typeof flags.price === "string" && flags.price ? flags.price : undefined,
    };
    if (subcmd === "init") {
      process.exitCode = await runReleaseInit(releaseOpts);
      return;
    }
    if (subcmd === "collect") {
      process.exitCode = await runReleaseCollect(releaseOpts);
      return;
    }
    if (subcmd === "manifest") {
      process.exitCode = await runReleaseManifest(releaseOpts);
      return;
    }
    if (subcmd === "publish") {
      process.exitCode = await runReleasePublish(releaseOpts);
      return;
    }
    if (subcmd === "verify") {
      const target = rest[0];
      if (!target) {
        console.error("Usage: ontologiql release verify <bundle-dir|manifest.json|arweave-tx-id>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runReleaseVerify(target, releaseOpts.root);
      return;
    }
    console.error(
      "Usage: ontologiql release init | collect | manifest | publish | verify <target>"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "ontology") {
    const ontologyOpts = {
      root:
        (typeof flags.root === "string" && flags.root ? flags.root : undefined) ||
        (typeof flags.home === "string" && flags.home ? flags.home : undefined),
      schema: typeof flags.schema === "string" && flags.schema ? flags.schema : undefined,
      dir: typeof flags.dir === "string" && flags.dir ? flags.dir : undefined,
      out:
        (typeof flags.out === "string" && flags.out ? flags.out : undefined) ||
        (typeof flags.output === "string" && flags.output ? flags.output : undefined),
      pack: typeof flags.pack === "string" && flags.pack ? flags.pack : undefined,
      name: rest[0],
      strict: Boolean(flags.strict),
      skipLint: Boolean(flags.skipLint),
      json: Boolean(flags.json),
      paths: rest,
      documentType:
        typeof flags.documentType === "string" && flags.documentType
          ? flags.documentType
          : undefined,
      ttl: typeof flags.ttl === "string" && flags.ttl ? flags.ttl : undefined,
      entityId: typeof flags.entityId === "string" && flags.entityId ? flags.entityId : undefined,
      check: Boolean(flags.check),
      metaSub: rest[0],
    };
    if (subcmd === "lint") {
      process.exitCode = await runOntologyLint(ontologyOpts);
      return;
    }
    if (subcmd === "generate") {
      process.exitCode = await runOntologyGenerate(ontologyOpts);
      return;
    }
    if (subcmd === "init") {
      process.exitCode = await runOntologyInit(ontologyOpts);
      return;
    }
    if (subcmd === "create-entity") {
      process.exitCode = await runOntologyCreateEntity(ontologyOpts);
      return;
    }
    if (subcmd === "import") {
      process.exitCode = await runOntologyImport(ontologyOpts);
      return;
    }
    if (subcmd === "scaffold") {
      process.exitCode = await runOntologyScaffold(ontologyOpts);
      return;
    }
    if (subcmd === "meta") {
      process.exitCode = await runOntologyMeta(ontologyOpts);
      return;
    }
    console.error(
      "Usage: ontologiql ontology lint | generate --out DIR | init | create-entity <Name> | import --pack legal | scaffold --schema FILE | meta status|patterns|promote"
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "documents") {
    const { runDocumentsPolicyCli } = await import("./documents-policy-cli.js");
    process.exitCode = await runDocumentsPolicyCli({
      action: subcmd,
      providers: typeof flags.provider === "string" ? flags.provider : undefined,
    });
    return;
  }

  if (cmd === "state") {
    if (subcmd === "migrate") {
      process.exitCode = await runStateMigrate({
        fromFiles: Boolean(flags.fromFiles),
        dryRun: Boolean(flags.dryRun),
        home: typeof flags.home === "string" && flags.home ? flags.home : undefined,
        json: Boolean(flags.json),
      });
      return;
    }
    console.error("Usage: ontologiql state migrate --from-files [--dry-run] [--home DIR] [--json]");
    process.exitCode = 1;
    return;
  }

  if (cmd === "memory") {
    const memoryOpts = {
      vault: typeof flags.vault === "string" ? flags.vault : undefined,
      scanRoot: typeof flags.scanRoot === "string" ? flags.scanRoot : undefined,
      dryRun: Boolean(flags.dryRun),
      json: Boolean(flags.json),
      checkStale: flags.checkStale === false ? false : true,
      requireWormRef: Boolean(flags.requireWormRef),
      openPrs: Boolean(flags.openPrs),
      filter: typeof flags.filter === "string" ? flags.filter : undefined,
      okfVersion: typeof flags.okfVersion === "string" ? flags.okfVersion : "0.2",
    };
    if (subcmd === "lint") {
      process.exitCode = await runMemoryLint(memoryOpts);
      return;
    }
    if (subcmd === "migrate") {
      process.exitCode = await runMemoryMigrate(memoryOpts);
      return;
    }
    if (subcmd === "query") {
      process.exitCode = await runMemoryQuery(memoryOpts);
      return;
    }
    if (subcmd === "rebuild") {
      process.exitCode = await runMemoryRebuild(memoryOpts);
      return;
    }
    console.error(
      "Usage: ontologiql memory lint [--check-stale] [--open-prs] | migrate --okf-version 0.2 | query --filter EXPR | rebuild [--vault DIR]"
    );
    process.exitCode = 1;
    return;
  }

  const harnessIds: HarnessId[] = ["claude", "codex", "cursor", "opencode"];
  if (harnessIds.includes(cmd as HarnessId)) {
    const dash = argv.indexOf("--");
    const forwarded = dash >= 0 ? argv.slice(dash + 1) : rest;
    if (flags.nonInteractive) {
      const timeoutRaw = typeof flags.timeout === "string" ? flags.timeout : "";
      const timeoutS = timeoutRaw ? Number(timeoutRaw) : undefined;
      const result = await runHarnessNonInteractive(
        cmd as HarnessId,
        {
          model: typeof flags.model === "string" ? flags.model : undefined,
          taskFile: typeof flags.taskFile === "string" ? flags.taskFile : undefined,
          instruction: typeof flags.message === "string" ? flags.message : undefined,
          workdir: typeof flags.workdir === "string" ? flags.workdir : undefined,
          timeoutS: Number.isFinite(timeoutS) ? timeoutS : undefined,
          inferenceUrl: typeof flags.inferenceUrl === "string" ? flags.inferenceUrl : undefined,
        },
        forwarded
      );
      process.exitCode = result.exitCode;
      return;
    }
    process.exitCode = await runHarness(cmd as HarnessId, forwarded);
    return;
  }

  if (cmd === "install") {
    console.log(`Run: curl -fsSL ${PRODUCT_LIVE_PUBLIC_ORIGIN}/install | bash`);
    console.log("Or: npm install -g clawql-mcp && ontologiql onboard");
    return;
  }

  if (cmd === "mcp-config") {
    const writeTarget = parseWriteTarget(flags.write);
    if (writeTarget) {
      const wr = await writeMcpConfigFile(writeTarget, {
        transport: flags.http ? "http" : "stdio",
        url: typeof flags.url === "string" ? flags.url : undefined,
      });
      console.log(
        `MCP config ${wr.created ? "created" : "updated"}: ${wr.path}` +
          (wr.backupPath ? `\nBackup: ${wr.backupPath}` : "")
      );
      return;
    }
    process.stdout.write(
      formatMcpConfig({
        transport: flags.http ? "http" : "stdio",
        url: typeof flags.url === "string" ? flags.url : undefined,
      })
    );
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  // The errors of the packages have their text in `reason`, and an empty message.
  const { reason } = (err ?? {}) as { reason?: unknown };
  const text = err instanceof Error ? err.message || reason : err;
  console.error("[clawql]", text);
  process.exit(1);
});

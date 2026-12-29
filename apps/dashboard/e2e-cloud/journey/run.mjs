#!/usr/bin/env node
/**
 * Launch journey against production Docker images.
 * Does not use CLAWQL_E2E_HARNESS. A step is pass only when its assertions ran
 * and succeeded. Unrun steps stay not_run. Failures stay fail.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomInt } from "node:crypto";

import {
  UNWRITTEN_STEPS,
  assertInternalPlanAvailable,
  auditChainVerified,
  auditFailureApprovalRefused,
  auditFailureRejectSucceeded,
  bothReplicasServed,
  extractCheckpointRef,
  finishedAssistantReplyText,
  finishedReplyVerified,
  haReplayPassed,
  hostedLockThreadId,
  isImageOnlyScanPdf,
  isRealDocx,
  localOnlyChatAccepted,
  localOnlyPrompt,
  mcpSessionsShared,
  memberRemovalVerified,
  networkCutTurnVerified,
  ordinaryMemberRestrictionsVerified,
  orgBRunnerListLeaksOrgA,
  orgDeletionCanaryLeaks,
  pairingUrlForRunner,
  privateDocLeakFindings,
  privateDocPrompt,
  resolveTeamMemberId,
  rollingDeployVerified,
  runnerLockedOut,
  signupPlanUntilT48Approved,
  t42Step7Accepted,
} from "./lib/assertions.mjs";
import { buildJourneyDocx } from "./lib/docx.mjs";
import { assertHarnessOff, redactSecrets } from "./lib/guards.mjs";
import { CookieJar, jsonPost, request } from "./lib/http.mjs";
import { mcpInitialize, toolResultText } from "./lib/mcp.mjs";
import {
  assertContainerNoHarness,
  builtImagesCommit,
  containerLogs,
  docker,
  dockerCapture,
  injectAuditLogFailure,
  journeyImages,
  probeUpstreams,
  reloadCaddyConfig,
  restoreAuditLog,
  scanContainersDiskForCanary,
  scanPostgresForCanary,
  waitForHttpReady,
} from "./lib/ops.mjs";
import { buildScanPdf, buildTwoPagePdf } from "./lib/pdf.mjs";
import { createSoftwarePasskey } from "./lib/webauthn.mjs";
import {
  createResults,
  defaultResultsPath,
  markRemainingNotRun,
  recordStep,
  stagePassed,
  summarize,
  writeResults,
} from "./lib/results.mjs";
import { STAGE1, T01_BLOCKED_POST_ACTIONS, stepsForStage } from "./lib/steps.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const composeFile = join(here, "compose/docker-compose.yml");
const haComposeFile = join(here, "compose/docker-compose.ha.yml");
const createInternalOrgScript = join(repoRoot, "scripts/ops/create-test-internal-org.mjs");
const authEnvFile = join(here, "results/.supabase-auth.env");

const defaultConsoleUrl = (
  process.env.CLAWQL_JOURNEY_CONSOLE_URL ?? "http://127.0.0.1:23040"
).replace(/\/$/, "");
const defaultGatewayUrl = (
  process.env.CLAWQL_JOURNEY_GATEWAY_URL ?? "http://127.0.0.1:28080"
).replace(/\/$/, "");
const haConsoleUrl = (
  process.env.CLAWQL_JOURNEY_HA_CONSOLE_URL ?? "http://127.0.0.1:23042"
).replace(/\/$/, "");
const haGatewayUrl = (
  process.env.CLAWQL_JOURNEY_HA_GATEWAY_URL ?? "http://127.0.0.1:28082"
).replace(/\/$/, "");
const defaultSupabaseUrl = (
  process.env.CLAWQL_JOURNEY_SUPABASE_URL ?? "http://127.0.0.1:29999"
).replace(/\/$/, "");
const containerSupabaseUrl = (
  process.env.CLAWQL_JOURNEY_CONTAINER_SUPABASE_URL ?? "http://supabase-auth:9999"
).replace(/\/$/, "");
const consoleImage = process.env.CLAWQL_JOURNEY_CONSOLE_IMAGE ?? "clawql-dashboard:journey";
const productImages = [
  consoleImage,
  process.env.CLAWQL_JOURNEY_GATEWAY_IMAGE ?? "clawql-mcp:journey",
  process.env.CLAWQL_JOURNEY_RUNNER_IMAGE ?? "clawql-runner:journey",
];
const stage = Number(process.env.CLAWQL_JOURNEY_STAGE ?? "1");
const fakeLogDir = process.env.CLAWQL_JOURNEY_FAKE_LOG_DIR ?? join(here, "results/fakes");
const bootOnly = process.env.CLAWQL_JOURNEY_BOOT_ONLY === "1";

async function loadLocalSupabaseEnv() {
  try {
    const raw = await readFile(authEnvFile, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key && val && !process.env[key]) {
        process.env[key] = val;
      }
    }
  } catch {
    // Optional: env vars may already be injected by caller.
  }
}

const OCR_SAFE_ALPHABET = "CEFLRTXZ2379";

function randomOcrSafeScanWord(len = 6) {
  let out = "QREF";
  for (let i = 0; i < len; i++) {
    out += OCR_SAFE_ALPHABET[randomInt(OCR_SAFE_ALPHABET.length)];
  }
  return out;
}

function createJourneyState() {
  return {
    orgA: null,
    orgB: null,
    memberB: null,
    memberC: null,
    uniqueWord: `journey${randomBytes(8).toString("hex")}`,
    docxWord: `docx${randomBytes(6).toString("hex")}`,
    scanWord: randomOcrSafeScanWord(6),
    privateWord: `priv${randomBytes(6).toString("hex")}`,
    privateNotePath: null,
    sessionA: null,
    noComputerSessionId: null,
    runnerId: null,
    memberBRunnerId: null,
    memberCRunnerId: null,
    pairingCode: null,
    keyA: null,
    guestLinkId: null,
    connectionId: null,
    notePath: null,
    fileId: null,
  };
}

/** Every secret from every org and replay, kept out of the results file and the output. */
const runSecrets = [];

function makeSecretTracker(secretsUsed) {
  return function rememberSecret(value) {
    if (!value || String(value).length < 8) return;
    secretsUsed.push(String(value));
    runSecrets.push(String(value));
  };
}

async function assertE2e404(baseUrl) {
  const paths = ["/api/e2e/control", "/api/e2e/reset", "/api/e2e/scenario", "/api/e2e/audit"];
  const evidence = [];
  for (const path of paths) {
    const res = await request(`${baseUrl}${path}`);
    evidence.push(`${path} → ${res.status}`);
    if (res.status !== 404) {
      throw new Error(`expected 404 for ${path} on ${baseUrl}, got ${res.status}`);
    }
  }
  return evidence.join("; ");
}

async function enrollSoftwarePasskey(consoleUrl, jar) {
  const challengeRes = await jsonPost(
    `${consoleUrl}/api/managed/security-keys`,
    { action: "enroll_challenge" },
    { jar, origin: consoleUrl }
  );
  if (challengeRes.status !== 200) {
    throw new Error(
      `passkey enroll_challenge failed ${challengeRes.status}: ${challengeRes.text.slice(0, 300)}`
    );
  }
  const rpId = String(challengeRes.json?.options?.rp?.id ?? "localhost").trim();
  const passkey = createSoftwarePasskey({ rpId, origin: consoleUrl });
  const regResponse = passkey.createRegistrationResponse(challengeRes.json);
  const verifyRes = await jsonPost(
    `${consoleUrl}/api/managed/security-keys`,
    {
      action: "enroll_verify",
      response: regResponse,
      label: "Journey Software Passkey",
    },
    { jar, origin: consoleUrl }
  );
  if (verifyRes.status !== 200) {
    throw new Error(
      `passkey enroll_verify failed ${verifyRes.status}: ${verifyRes.text.slice(0, 300)}`
    );
  }
  return passkey;
}

async function signupOrg(consoleUrl, label, rememberSecret = () => {}) {
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const serviceRole = process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!anon || !serviceRole) {
    throw new Error(
      "Sign-up needs local Supabase Auth credentials (NEXT_PUBLIC_SUPABASE_ANON_KEY and CLAWQL_SUPABASE_SERVICE_ROLE_KEY). Run boot.sh first."
    );
  }

  const plan = signupPlanUntilT48Approved();
  assertInternalPlanAvailable([plan]);

  const suffix = randomBytes(4).toString("hex");
  const orgId = `org_journey_${label}_${suffix}`;
  const orgName = `Journey Org ${label.toUpperCase()} ${suffix}`;
  const email = `journey-${label}-${suffix}@journey.local`;
  const password = `JourneyPass_${randomBytes(10).toString("hex")}!`;
  rememberSecret(password);

  // Use the test-only CLI command (strictly refused in production) to seed the
  // org on the `internal` plan and link its admin in local Supabase Auth.
  const seeded = await docker([
    "run",
    "--rm",
    "--network",
    "clawql-launch-journey_default",
    "-v",
    `${createInternalOrgScript}:/tmp/create-test-internal-org.mjs:ro`,
    "-e",
    "NODE_ENV=test",
    "-e",
    "CLAWQL_ALLOW_TEST_INTERNAL_ORG=1",
    "-e",
    `CLAWQL_CONSOLE_ORIGIN=${consoleUrl}`,
    "-e",
    `CLAWQL_SUPABASE_URL=${containerSupabaseUrl}`,
    "-e",
    `CLAWQL_SUPABASE_SERVICE_ROLE_KEY=${serviceRole}`,
    "-e",
    "CLAWQL_HOME=/data/clawql",
    "-e",
    "CLAWQL_STATE_HOME=/data/clawql",
    "-e",
    `CLAWQL_CONNECTION_SECRETS_KEY=${process.env.CLAWQL_CONNECTION_SECRETS_KEY ?? "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}`,
    "-e",
    "CLAWQL_STATE_DATABASE_URL=postgresql://clawql_state_app:clawql_state_app_pw@postgres:5432/clawql_journey",
    "-e",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL=postgresql://clawql_state_system_login:clawql_state_system_pw@postgres:5432/clawql_journey",
    "-e",
    `CLAWQL_TEST_ORG_PASSWORD=${password}`,
    consoleImage,
    "node",
    "/tmp/create-test-internal-org.mjs",
    "--org-id",
    orgId,
    "--org-name",
    orgName,
    "--email",
    email,
    "--display-name",
    `Journey Admin ${label.toUpperCase()}`,
  ]);
  const created = JSON.parse(String(seeded.stdout).trim());
  const jar = await loginWithPassword(consoleUrl, created.email, password);
  const passkey = await enrollSoftwarePasskey(consoleUrl, jar);
  return {
    orgId: created.orgId,
    orgName: created.orgName,
    planId: created.planId,
    userId: created.userId,
    email: created.email,
    password,
    jar,
    signPasskeyChallenge: (challengePayload) => passkey.createAssertionResponse(challengePayload),
  };
}

async function signupStandaloneAuthUser(email, password, displayName = "Journey Member B") {
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!anon) {
    throw new Error("NEXT_PUBLIC_SUPABASE_ANON_KEY is required for local Supabase Auth signup");
  }
  const res = await request(`${defaultSupabaseUrl}/auth/v1/signup`, {
    method: "POST",
    headers: {
      apikey: anon,
      Authorization: `Bearer ${anon}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email,
      password,
      data: { full_name: displayName },
    }),
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`local Supabase Auth signup failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const userId = String(res.json?.user?.id ?? res.json?.id ?? "").trim();
  if (!userId) {
    throw new Error(`local Supabase Auth signup missing user id: ${res.text.slice(0, 200)}`);
  }
  return { userId, email, password };
}

async function loginWithPassword(consoleUrl, email, password) {
  const jar = new CookieJar();
  const res = await jsonPost(
    `${consoleUrl}/api/auth/login`,
    { email, password },
    { jar, origin: consoleUrl }
  );
  if (res.status !== 200) {
    throw new Error(`login failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  return jar;
}

async function issueKey(consoleUrl, jar, name, rememberSecret, extra = {}) {
  const res = await jsonPost(
    `${consoleUrl}/api/managed/keys`,
    { name, ...extra },
    { jar, origin: consoleUrl }
  );
  if (res.status !== 200) {
    throw new Error(`issue key failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const token =
    typeof res.json?.secret === "string"
      ? res.json.secret
      : typeof res.json?.token === "string"
        ? res.json.token
        : typeof res.json?.apiKey === "string"
          ? res.json.apiKey
          : typeof res.json?.key === "string"
            ? res.json.key
            : null;
  if (!token) {
    throw new Error(`issue key response had no token: ${res.text.slice(0, 300)}`);
  }
  rememberSecret(token);
  return { token, body: res.json };
}

async function mcpRecall(gatewayUrl, token, query) {
  const { rpc } = await mcpInitialize(gatewayUrl, token);
  return rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "memory_recall", arguments: { query } },
  });
}

async function mcpRecallStatus(gatewayUrl, token, query) {
  try {
    const res = await mcpRecall(gatewayUrl, token, query);
    return res.status;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const match = msg.match(/MCP initialize failed (\d{3})/);
    if (match) return Number(match[1]);
    throw err;
  }
}

async function uploadMemoryFile(consoleUrl, jar, bytes, filename, type, fields = {}) {
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), filename);
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null) form.set(k, String(v));
  }
  return request(`${consoleUrl}/api/managed/memory`, {
    method: "POST",
    jar,
    origin: consoleUrl,
    body: form,
  });
}

async function uploadDocumentFile(consoleUrl, jar, bytes, filename, type, fields = {}) {
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), filename);
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null) form.set(k, String(v));
  }
  return request(`${consoleUrl}/api/managed/documents`, {
    method: "POST",
    jar,
    origin: consoleUrl,
    body: form,
  });
}

async function waitForDocumentJobReady(consoleUrl, jar, jobId, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastJob = null;
  while (Date.now() < deadline) {
    const res = await request(`${consoleUrl}/api/managed/documents/jobs`, {
      jar,
      origin: consoleUrl,
    });
    if (res.status !== 200) {
      throw new Error(`document jobs poll failed ${res.status}: ${res.text.slice(0, 200)}`);
    }
    const job = (res.json?.jobs ?? []).find((row) => row?.id === jobId);
    if (job) {
      lastJob = job;
      if (job.status === "ready") return job;
      if (job.status === "failed" || job.status === "cancelled") {
        throw new Error(
          `document job ${jobId} ended with status=${job.status}: ${job.error ?? "unknown error"}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(
    `document job ${jobId} did not reach ready within ${timeoutMs}ms (last=${JSON.stringify(lastJob)})`
  );
}

async function runStep(results, spec, fn, resultsPath = null) {
  const started = Date.now();
  try {
    const evidence = JSON.parse(redactSecrets(JSON.stringify((await fn()) ?? null), runSecrets));
    const durationMs = Date.now() - started;
    recordStep(results, {
      id: spec.id,
      title: spec.title,
      status: "pass",
      durationMs,
      detail: "assertions succeeded",
      evidence,
    });
    process.stderr.write(`[journey] step ${spec.id} PASS (${durationMs}ms)\n`);
    if (resultsPath) await writeResults(results, resultsPath).catch(() => undefined);
    return true;
  } catch (err) {
    const durationMs = Date.now() - started;
    const detail = redactSecrets(err instanceof Error ? err.message : String(err), runSecrets);
    recordStep(results, {
      id: spec.id,
      title: spec.title,
      status: "fail",
      durationMs,
      detail,
    });
    process.stderr.write(`[journey] step ${spec.id} FAIL (${durationMs}ms): ${detail}\n`);
    if (resultsPath) await writeResults(results, resultsPath).catch(() => undefined);
    return false;
  }
}

async function readFakeLogs() {
  if (!fakeLogDir) return "";
  const names = await readdir(fakeLogDir);
  const parts = [];
  for (const name of names) {
    parts.push(await readFile(join(fakeLogDir, name), "utf8"));
  }
  return parts.join("\n");
}

function runnerIdsFromList(body) {
  const rows = body?.runners ?? body?.computers ?? [];
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => row?.id).filter(Boolean);
}

async function prepareApprovalProof({
  consoleUrl,
  jar,
  org,
  permissionId,
  requireHighTier = false,
}) {
  const challengeRes = await jsonPost(
    `${consoleUrl}/api/managed/agent-chat`,
    { action: "approve_challenge", permissionId },
    { jar, origin: consoleUrl }
  );
  if (challengeRes.status === 400 && /only issued for high-tier/i.test(challengeRes.text)) {
    if (requireHighTier) {
      throw new Error(`expected high-tier passkey challenge for ${permissionId}, got 400`);
    }
    return null;
  }
  if (challengeRes.status !== 200) {
    throw new Error(
      `approve_challenge failed ${challengeRes.status}: ${challengeRes.text.slice(0, 300)}`
    );
  }
  if (typeof org?.signPasskeyChallenge !== "function") {
    throw new Error(
      "Org has no registered WebAuthn authenticator to sign approve_challenge; the journey refuses e2e_passkey bypasses."
    );
  }
  const assertionResponse = await org.signPasskeyChallenge(challengeRes.json);
  return { method: "webauthn", response: assertionResponse };
}

async function decidePermission({
  consoleUrl,
  jar,
  org,
  permission,
  decision,
  preApprovalProof = undefined,
  requireHighTier = false,
}) {
  let approvalProof = preApprovalProof;
  if (decision === "allow-once" && approvalProof === undefined) {
    approvalProof = await prepareApprovalProof({
      consoleUrl,
      jar,
      org,
      permissionId: permission.id,
      requireHighTier,
    });
  }
  return jsonPost(
    `${consoleUrl}/api/managed/agent-chat`,
    {
      action: "decide_permission",
      permissionId: permission.id,
      decision,
      ...(permission.argumentDigest ? { argumentDigest: permission.argumentDigest } : {}),
      ...(approvalProof ? { approvalProof } : {}),
    },
    { jar, origin: consoleUrl }
  );
}

const JOURNEY_MODEL_ID = "journey-fake-model";

async function resolveCodingAgentModelId(consoleUrl, jar, providerId = "claude") {
  const listed = await request(`${consoleUrl}/api/managed/agent-chat`, {
    jar,
    origin: consoleUrl,
  });
  const providers = listed.json?.providers ?? [];
  const match = providers.find((p) => p?.id === providerId);
  const first = Array.isArray(match?.models)
    ? match.models.find((m) => typeof m === "string" && m.trim())
    : null;
  return first ?? "claude-sonnet-4-6";
}

function countAssistantMessages(session) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  return msgs.filter((m) => m?.role === "agent").length;
}

/** Wait until the turn stops running, whether it finished or was blocked. */
async function waitForTurnSettled(
  consoleUrl,
  jar,
  sessionId,
  { minAssistantMessages = 1, timeoutMs = 60_000 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let lastSession = null;
  while (Date.now() < deadline) {
    const listed = await request(`${consoleUrl}/api/managed/agent-chat`, {
      jar,
      origin: consoleUrl,
    });
    const session = (listed.json?.sessions ?? []).find((row) => row?.id === sessionId);
    if (session) {
      lastSession = session;
      if (session.status === "blocked") return session;
      if (
        finishedAssistantReplyText(session) &&
        countAssistantMessages(session) >= minAssistantMessages
      ) {
        return session;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `agent-chat turn ${sessionId} did not finish within ${timeoutMs}ms (status=${lastSession?.status}, last=${JSON.stringify(lastSession?.messages?.at(-1) ?? null).slice(0, 300)})`
  );
}

async function waitForTurnComplete(consoleUrl, jar, sessionId, options) {
  const session = await waitForTurnSettled(consoleUrl, jar, sessionId, options);
  if (session.status === "blocked") {
    throw new Error(`agent-chat turn ${sessionId} was blocked: ${session.reason}`);
  }
  return session;
}

/** Wait for the reply to the newest prompt and require `expectText` (and `source`) in it. */
async function requireFinishedReply(consoleUrl, jar, sessionId, { expectText, source, ...wait }) {
  const session = await waitForTurnComplete(consoleUrl, jar, sessionId, wait);
  const verdict = finishedReplyVerified({ session, expectText, source });
  if (!verdict.ok) throw new Error(`chat reply check failed: ${verdict.failures.join(" | ")}`);
  return session;
}

function promptWithReference(prompt) {
  const reference = `ref${randomBytes(6).toString("hex")}`;
  return { reference, prompt: `${prompt} Repeat reference ${reference}.` };
}

/**
 * Send a prompt to the cloud model and require a finished, uncut reply to that exact
 * prompt. HTTP 200 only means the turn started.
 */
async function askCloudModel({
  consoleUrl,
  jar,
  prompt,
  sessionId = null,
  attachedNotePaths = null,
  expectText = [],
  source = null,
}) {
  const asked = promptWithReference(prompt);
  const sent = await jsonPost(
    `${consoleUrl}/api/managed/agent-chat`,
    {
      prompt: asked.prompt,
      providerId: "openai",
      modelId: JOURNEY_MODEL_ID,
      ...(sessionId ? { sessionId } : {}),
      ...(attachedNotePaths ? { attachedNotePaths } : {}),
    },
    { jar, origin: consoleUrl }
  );
  if (sent.status !== 200 || !sent.json?.session?.id) {
    throw new Error(`cloud chat failed ${sent.status}: ${sent.text.slice(0, 300)}`);
  }
  return requireFinishedReply(consoleUrl, jar, sent.json.session.id, {
    expectText: [asked.reference, ...expectText],
    source,
  });
}

async function waitForPending(
  consoleUrl,
  jar,
  { sessionId = null, excludeId = null, timeoutMs = 30_000 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listed = await request(`${consoleUrl}/api/managed/agent-chat`, {
      jar,
      origin: consoleUrl,
    });
    const sessions = listed.json?.sessions ?? [];
    const match = sessions.find(
      (row) =>
        row?.pendingPermission?.id &&
        (!sessionId || row.id === sessionId) &&
        (!excludeId || row.pendingPermission.id !== excludeId)
    );
    if (match?.pendingPermission?.id) return match.pendingPermission;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("no parked approval appeared for the coding-agent turn");
}

async function runnerHasFile(
  name,
  { containerName = "clawql-journey-runner", newerThan = null } = {}
) {
  const newer = newerThan ? `-newer ${JSON.stringify(newerThan)}` : "";
  const { stdout } = await docker([
    "exec",
    containerName,
    "sh",
    "-c",
    `find /home/runner -name ${JSON.stringify(name)} ${newer} -print`,
  ]);
  return stdout.includes(name);
}

async function pairAndStartRunner({
  consoleUrl,
  jar,
  ha = false,
  profile = "runner",
  serviceName = "runner",
  containerName = "clawql-journey-runner",
  label = "journey-runner",
  rememberSecret,
}) {
  const pairUrl = pairingUrlForRunner({ ha });
  if (!pairUrl.startsWith("https://")) {
    throw new Error("runner pairing URL must be https");
  }
  const codeRes = await jsonPost(
    `${consoleUrl}/api/managed/runners`,
    { action: "issue_code" },
    { jar, origin: consoleUrl }
  );
  if (codeRes.status !== 200) {
    throw new Error(`issue pairing code failed ${codeRes.status}: ${codeRes.text.slice(0, 300)}`);
  }
  const code = codeRes.json?.code;
  if (!code) throw new Error("pairing code missing from response");
  rememberSecret(code);

  const composeArgs = ha
    ? [
        "compose",
        "-f",
        composeFile,
        "-f",
        haComposeFile,
        "--profile",
        profile,
        "up",
        "-d",
        serviceName,
      ]
    : ["compose", "-f", composeFile, "--profile", profile, "up", "-d", serviceName];
  await execFileAsync("docker", composeArgs, { env: process.env });
  await dockerCapture(["network", "connect", "clawql-launch-journey_default", containerName]);

  // The person's own GitHub login on their computer. Pushes use it, not the console's token.
  // Each computer has its own repository, as unrelated histories cannot share a branch.
  const repo = `journey-org/${containerName === "clawql-journey-runner" ? "journey-repo" : containerName}`;
  const gitLogin = `ghp_journey_${randomBytes(12).toString("hex")}`;
  rememberSecret(gitLogin);
  await docker([
    "exec",
    "-e",
    `GIT_LOGIN=${gitLogin}`,
    containerName,
    "sh",
    "-c",
    [
      "set -eu",
      "git config --global credential.helper store",
      `umask 077 && printf 'https://journey:%s@github.journey.local\\n' "$GIT_LOGIN" > /home/runner/.git-credentials && umask 022`,
      'if [ -f /home/runner/.ClawQL/runner/runner.pid ]; then kill "$(cat /home/runner/.ClawQL/runner/runner.pid)" 2>/dev/null || true; rm -f /home/runner/.ClawQL/runner/runner.pid; fi',
      "mkdir -p /home/runner/journey-project",
      "cd /home/runner/journey-project",
      `if [ ! -d .git ]; then git init -b main && git config user.email journey@journey.local && git config user.name 'Journey Runner' && echo 'journey base' > README.md && git add README.md && git commit -m 'init' && git remote add origin https://github.journey.local/${repo}.git; fi`,
      "GIT_TERMINAL_PROMPT=0 git push -u origin main 2>&1",
      "if ! grep -q '/home/runner/journey-project' /home/runner/.ClawQL/runner/projects.json 2>/dev/null; then ontologiql runner projects add /home/runner/journey-project; fi",
    ].join(" && "),
  ]);
  await docker([
    "exec",
    containerName,
    "ontologiql",
    "runner",
    "pair",
    "--code",
    code,
    "--url",
    pairUrl,
    "--label",
    label,
  ]);
  await docker([
    "exec",
    "-d",
    containerName,
    "sh",
    "-c",
    ": > /tmp/runner-up.log && exec ontologiql runner up --no-sandbox >> /tmp/runner-up.log 2>&1",
  ]);

  let runnerId = codeRes.json?.runnerId ?? null;
  let projectId = null;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const listedRunners = await request(`${consoleUrl}/api/managed/runners`, {
      jar,
      origin: consoleUrl,
    });
    const rows = listedRunners.json?.runners ?? listedRunners.json?.computers ?? [];
    const match =
      rows.find((row) => row?.label === label && row?.online) ??
      rows.find((row) => row?.online) ??
      rows[0];
    if (match?.id) {
      runnerId = match.id;
      projectId = match.capabilities?.projects?.[0]?.id ?? match.projects?.[0]?.id ?? null;
      if (match.online && projectId) break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { code, pairUrl, runnerId, projectId };
}

async function waitForRunnerLockout(containerName, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastOutput = "";
  while (Date.now() < deadline) {
    const status = await dockerCapture(["exec", containerName, "ontologiql", "runner", "status"]);
    const upLog = await dockerCapture(["exec", containerName, "cat", "/tmp/runner-up.log"]);
    lastOutput = `${upLog.output}\n${status.output}`.trim();
    const logs = await containerLogs(containerName);
    if (runnerLockedOut({ output: `${lastOutput}\n${logs}` })) {
      return { locked: true, lastOutput };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { locked: false, lastOutput };
}

/**
 * Shared Steps 3 through 8 runner. Used both by Steps 1-18 and by Step 21
 * (rolling deploy during active turns).
 */
async function runSteps3To8({
  consoleUrl,
  gatewayUrl,
  ha = false,
  state,
  rememberSecret,
  results,
  byId,
  onStep3Started = null,
  includeNetworkCut = true,
}) {
  await runStep(results, byId["3"], async () => {
    const modelKey = `sk-journey-${randomBytes(12).toString("hex")}`;
    rememberSecret(modelKey);
    const add = await jsonPost(
      `${consoleUrl}/api/managed/connections`,
      { action: "add_account", providerId: "openai", secret: modelKey },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (add.status !== 200) {
      throw new Error(`add model key failed ${add.status}: ${add.text.slice(0, 300)}`);
    }
    state.connectionId = add.json?.account?.id ?? null;
    if (typeof onStep3Started === "function") onStep3Started();
    const completed = await askCloudModel({
      consoleUrl,
      jar: state.orgA.jar,
      prompt: "Say hello in one short sentence.",
      expectText: ["Journey fake model answer."],
    });
    state.sessionA = completed.id;
    state.noComputerSessionId = state.sessionA;
    return { sessionId: state.sessionA, reply: finishedAssistantReplyText(completed) };
  });

  await runStep(results, byId["4"], async () => {
    const policy = await jsonPost(
      `${consoleUrl}/api/managed/data-policy`,
      { documents: "cloud_allowed", allowedProviders: ["openai"] },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (policy.status >= 400) {
      throw new Error(
        `document data-policy update failed ${policy.status}: ${policy.text.slice(0, 300)}`
      );
    }
    const pdf = buildTwoPagePdf({
      page1: "Page one of the journey PDF.",
      page2: `The secret page two word is ${state.uniqueWord}.`,
    });
    const upload = await uploadMemoryFile(
      consoleUrl,
      state.orgA.jar,
      pdf,
      // Note paths repeat across orgs. A unique name keeps org B's probes off its own file.
      `journey-${randomBytes(4).toString("hex")}.pdf`,
      "application/pdf"
    );
    if (upload.status !== 200) {
      throw new Error(`PDF upload failed ${upload.status}: ${upload.text.slice(0, 300)}`);
    }
    state.fileId = upload.json?.id ?? upload.json?.documentId ?? state.fileId;
    state.notePath = upload.json?.notePath ?? state.notePath;
    if (!state.notePath) throw new Error("PDF upload did not return a note path");
    const completed = await askCloudModel({
      consoleUrl,
      jar: state.orgA.jar,
      sessionId: state.sessionA,
      prompt: "What is on page 2 of the uploaded PDF?",
      expectText: [state.uniqueWord],
      source: { notePath: state.notePath, page: 2 },
    });
    const original = await request(
      `${consoleUrl}/api/managed/documents/original?notePath=${encodeURIComponent(state.notePath)}`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (original.status !== 200 || !original.text.startsWith("%PDF-")) {
      throw new Error(`the source did not open the PDF (${original.status})`);
    }
    return {
      upload: upload.status,
      reply: finishedAssistantReplyText(completed),
      source: { notePath: state.notePath, page: 2, opens: original.status },
    };
  });

  await runStep(results, byId["5"], async () => {
    const marked = await issueKey(consoleUrl, state.orgA.jar, "journey-a-openai", rememberSecret, {
      aiProvider: "openai",
    });
    const found = await mcpRecall(gatewayUrl, marked.token, "secret page two word");
    const foundText = toolResultText(found.body);
    if (!foundText.includes(state.uniqueWord)) {
      throw new Error(
        `provider-marked key did not recall the PDF word: ${foundText.slice(0, 300)}`
      );
    }
    const plain = await issueKey(
      consoleUrl,
      state.orgA.jar,
      "journey-a-noprovider",
      rememberSecret
    );
    const withheld = await mcpRecall(gatewayUrl, plain.token, "secret page two word");
    const withheldText = `${toolResultText(withheld.body)}\n${JSON.stringify(withheld.body)}`;
    if (withheldText.includes(state.uniqueWord)) {
      throw new Error("key with no provider received document text");
    }
    if (!/withheld/.test(withheldText)) {
      throw new Error(
        `key with no provider did not return withheld: ${withheldText.slice(0, 300)}`
      );
    }
    return { found: true };
  });

  await runStep(results, byId["6"], async () => {
    const paired = await pairAndStartRunner({
      consoleUrl,
      jar: state.orgA.jar,
      ha,
      rememberSecret,
    });
    state.pairingCode = paired.code;
    state.runnerId = paired.runnerId;
    state.projectId = paired.projectId;

    // Connect fake GitHub token so Step 7e PR creation talks to the fake outside GitHub API.
    const ghToken = `ghp_journey_${randomBytes(12).toString("hex")}`;
    rememberSecret(ghToken);
    const addGitHub = await jsonPost(
      `${consoleUrl}/api/managed/connections`,
      { action: "add_account", providerId: "github", secret: ghToken },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (addGitHub.status !== 200) {
      throw new Error(`add GitHub failed ${addGitHub.status}: ${addGitHub.text.slice(0, 300)}`);
    }

    const claudeModelId = await resolveCodingAgentModelId(consoleUrl, state.orgA.jar, "claude");
    state.claudeModelId = claudeModelId;

    // The runner container is reused by later orgs and replays, so only a file written
    // after this point counts as this turn's change.
    const turnStartMark = "/tmp/journey-step6-start";
    await docker(["exec", "clawql-journey-runner", "touch", turnStartMark]);

    const turn = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt:
          "Create a file named journey-change.txt with the word paired. Then create a file named journey-reject.txt with the word rejected.",
        providerId: "claude",
        modelId: claudeModelId,
        runnerId: state.runnerId,
        ...(state.projectId ? { projectId: state.projectId } : {}),
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (turn.status !== 200) {
      throw new Error(`coding-agent turn failed ${turn.status}: ${turn.text.slice(0, 300)}`);
    }
    state.sessionA = turn.json?.session?.id ?? state.sessionA;
    const first = await waitForPending(consoleUrl, state.orgA.jar, { sessionId: state.sessionA });
    const allow = await decidePermission({
      consoleUrl,
      jar: state.orgA.jar,
      org: state.orgA,
      permission: first,
      decision: "allow-once",
    });
    if (allow.status !== 200) {
      throw new Error(`approve failed ${allow.status}: ${allow.text.slice(0, 300)}`);
    }
    const second = await waitForPending(consoleUrl, state.orgA.jar, {
      sessionId: state.sessionA,
      excludeId: first.id,
    });
    const reject = await decidePermission({
      consoleUrl,
      jar: state.orgA.jar,
      org: state.orgA,
      permission: second,
      decision: "reject-once",
    });
    if (reject.status !== 200) {
      throw new Error(`reject failed ${reject.status}: ${reject.text.slice(0, 300)}`);
    }
    await requireFinishedReply(consoleUrl, state.orgA.jar, state.sessionA, {
      expectText: ["created journey-change.txt", "rejected journey-reject.txt"],
    });
    if (!(await runnerHasFile("journey-change.txt", { newerThan: turnStartMark }))) {
      throw new Error("approved change journey-change.txt was not on the runner");
    }
    if (await runnerHasFile("journey-reject.txt")) {
      throw new Error("rejected change journey-reject.txt was applied");
    }
    return { paired: true, approved: first.id, rejected: second.id, pairUrl: paired.pairUrl };
  });

  await runStep(results, byId["7"], async () => {
    if (!state.sessionA) throw new Error("no org A thread");

    // 7a. T42a rewind: fetch real checkpoint id, preview rewind, and revert.
    const listedSessions = await request(`${consoleUrl}/api/managed/agent-chat`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    const sessionRow = (listedSessions.json?.sessions ?? []).find(
      (row) => row?.id === state.sessionA
    );
    const checkpointRef = extractCheckpointRef(sessionRow);
    if (!checkpointRef) {
      throw new Error("no real T42 checkpointRef found on org A session for rewind");
    }

    const previewRewind = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "preview_revert_turn", sessionId: state.sessionA, checkpointRef },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const rewind = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "revert_turn", sessionId: state.sessionA, checkpointRef },
      { jar: state.orgA.jar, origin: consoleUrl }
    );

    // 7b. T42c files: browse, read README.md for its optimistic-lock hash, edit, and read back.
    const editMarker = `edited-${randomBytes(4).toString("hex")}`;
    await request(
      `${consoleUrl}/api/managed/agent-chat?sessionId=${encodeURIComponent(state.sessionA)}&workspaceFiles=1`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const origReadme = await request(
      `${consoleUrl}/api/managed/agent-chat?sessionId=${encodeURIComponent(state.sessionA)}&workspaceFile=${encodeURIComponent("README.md")}`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const origContent = String(origReadme.json?.file?.content ?? "journey base\n");
    const origHash = String(origReadme.json?.file?.contentHash ?? "").trim();
    const fileWrite = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        action: "write_workspace_file",
        sessionId: state.sessionA,
        path: "README.md",
        content: `${origContent.trimEnd()}\n${editMarker}\n`,
        ...(origHash ? { ifMatchContentHash: origHash } : {}),
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const fileRead = await request(
      `${consoleUrl}/api/managed/agent-chat?sessionId=${encodeURIComponent(state.sessionA)}&workspaceFile=${encodeURIComponent("README.md")}`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const fileReadMatches =
      fileRead.status === 200 &&
      String(fileRead.json?.file?.content ?? fileRead.text).includes(editMarker);

    // 7c. T42c terminal: status -> allow-once -> create -> input -> read -> close.
    const ptyMarker = `journey-pty-${randomBytes(4).toString("hex")}`;
    await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_status", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const ptyApprove = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_decide", sessionId: state.sessionA, decision: "allow-once" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (ptyApprove.status !== 200) {
      throw new Error(`pty_decide failed ${ptyApprove.status}: ${ptyApprove.text.slice(0, 200)}`);
    }
    const ptyCreate = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_create", sessionId: state.sessionA, cols: 80, rows: 24 },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (ptyCreate.status !== 200) {
      throw new Error(`pty_create failed ${ptyCreate.status}: ${ptyCreate.text.slice(0, 200)}`);
    }
    await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_input", sessionId: state.sessionA, data: `echo ${ptyMarker}\r` },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    let terminalOutputMatches = false;
    const termDeadline = Date.now() + 15_000;
    while (Date.now() < termDeadline) {
      const ptyRead = await jsonPost(
        `${consoleUrl}/api/managed/agent-chat`,
        { action: "pty_read", sessionId: state.sessionA, afterSeq: 0 },
        { jar: state.orgA.jar, origin: consoleUrl }
      );
      if (ptyRead.status === 200 && JSON.stringify(ptyRead.json ?? "").includes(ptyMarker)) {
        terminalOutputMatches = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_close", sessionId: state.sessionA, reason: "journey_step7_done" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );

    // 7d. T42d preview browser: status -> allow-once -> start -> read status -> close.
    await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "hosted_browser", sessionId: state.sessionA, browserAction: "status" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const previewApprove = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        action: "hosted_browser",
        sessionId: state.sessionA,
        browserAction: "decide",
        target: "browser",
        decision: "allow-once",
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (previewApprove.status !== 200) {
      throw new Error(
        `preview decide failed ${previewApprove.status}: ${previewApprove.text.slice(0, 200)}`
      );
    }
    const previewStart = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        action: "hosted_browser",
        sessionId: state.sessionA,
        browserAction: "start",
        width: 1280,
        height: 800,
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const previewGet = await request(
      `${consoleUrl}/api/managed/agent-chat?sessionId=${encodeURIComponent(state.sessionA)}&browser=1`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "hosted_browser", sessionId: state.sessionA, browserAction: "close" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );

    // 7e. T42b pull request: park PR approval -> approve -> confirm PR URL.
    const prReq = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        action: "open_pull_request",
        sessionId: state.sessionA,
        repository: { fullName: "journey-org/journey-repo" },
        branch: `journey/t42-${randomBytes(3).toString("hex")}`,
        base: "main",
        title: "Journey T42 pull request",
        body: "Automated T22 step 7 pull request.",
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (prReq.status !== 200) {
      throw new Error(`open_pull_request failed ${prReq.status}: ${prReq.text.slice(0, 200)}`);
    }
    const prPending =
      prReq.json?.session?.pendingPermission ??
      (await waitForPending(consoleUrl, state.orgA.jar, { sessionId: state.sessionA }));
    const prApprove = await decidePermission({
      consoleUrl,
      jar: state.orgA.jar,
      org: state.orgA,
      permission: prPending,
      decision: "allow-once",
      requireHighTier: true,
    });
    if (prApprove.status !== 200) {
      throw new Error(
        `open_pull_request approval failed ${prApprove.status}: ${prApprove.text.slice(0, 200)}`
      );
    }
    const pullRequestUrl =
      prApprove.json?.session?.pullRequest?.url ??
      prApprove.json?.session?.pullRequests?.at?.(-1)?.url ??
      null;

    // 7f. Create guest link loudly so Step 11's cross-company guest-link check can never be skipped.
    const guestRes = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "create_guest_link", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    rememberSecret(guestRes.json?.token);
    if (guestRes.status !== 200 || !guestRes.json?.link?.linkId) {
      throw new Error(
        `create_guest_link failed in step 7 (${guestRes.status}): ${guestRes.text.slice(0, 300)}`
      );
    }
    state.guestLinkId = guestRes.json.link.linkId;

    const verdict = t42Step7Accepted({
      previewRewindStatus: previewRewind.status,
      rewindStatus: rewind.status,
      fileWriteStatus: fileWrite.status,
      fileReadMatches,
      terminalOutputMatches,
      previewStatus: previewStart.status === 200 ? previewGet.status : previewStart.status,
      pullRequestUrl,
      guestLinkId: state.guestLinkId,
    });
    if (!verdict.ok) {
      throw new Error(
        `T42 step 7 failed: ${verdict.failures.join(" | ")} (previewStart=${previewStart.status}:${previewStart.text.slice(0, 120)})`
      );
    }
    return {
      checkpointRef,
      pullRequestUrl,
      guestLinkId: state.guestLinkId,
      terminalOutputMatches,
      fileReadMatches,
    };
  });

  if (!includeNetworkCut) return;

  await runStep(results, byId["8"], async () => {
    const prevListed = await request(`${consoleUrl}/api/managed/agent-chat`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    const prevCount = countAssistantMessages(
      (prevListed.json?.sessions ?? []).find((r) => r?.id === state.sessionA)
    );
    const prompt = `Keep working through a network cut. Reference ${randomBytes(6).toString("hex")}.`;
    const turn = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt,
        sessionId: state.sessionA,
        providerId: "claude",
        modelId:
          state.claudeModelId ??
          (await resolveCodingAgentModelId(consoleUrl, state.orgA.jar, "claude")),
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (turn.status !== 200) {
      throw new Error(`turn did not start: ${turn.status} ${turn.text.slice(0, 200)}`);
    }
    // Cut the network only once the agent on the runner has the prompt.
    const startDeadline = Date.now() + 30_000;
    while (!(await readFakeLogs()).includes(prompt)) {
      if (Date.now() > startDeadline) throw new Error("agent never started the network-cut turn");
      await new Promise((r) => setTimeout(r, 200));
    }
    await docker([
      "network",
      "disconnect",
      "clawql-launch-journey_default",
      "clawql-journey-runner",
    ]);
    let statusWhenCut = null;
    try {
      const during = await request(`${consoleUrl}/api/managed/agent-chat`, {
        jar: state.orgA.jar,
        origin: consoleUrl,
      });
      statusWhenCut = (during.json?.sessions ?? []).find((r) => r?.id === state.sessionA)?.status;
      if (statusWhenCut !== "working") {
        throw new Error(`the turn was ${statusWhenCut}, not working, when the network was cut`);
      }
      await new Promise((r) => setTimeout(r, 60_000));
    } finally {
      await docker([
        "network",
        "connect",
        "clawql-launch-journey_default",
        "clawql-journey-runner",
      ]);
    }
    const finished = await waitForTurnComplete(consoleUrl, state.orgA.jar, state.sessionA, {
      minAssistantMessages: prevCount + 1,
      timeoutMs: 60_000,
    });
    const verdict = networkCutTurnVerified({
      session: finished,
      prompt,
      previousReplies: prevCount,
      expectedParts: [
        "Starting work before network cut...",
        "Finished work after network cut cleanly.",
      ],
    });
    if (!verdict.ok) {
      throw new Error(`turn lost or repeated something: ${verdict.failures.join(" | ")}`);
    }
    return { status: turn.status, statusWhenCut, newReplies: 1 };
  });
}

async function orgBRepeatAndCrossCheck({
  consoleUrl,
  gatewayUrl,
  ha,
  byId,
  state,
  rememberSecret,
}) {
  if (!state.orgB?.jar) throw new Error("org B session missing");
  const missing = ["sessionA", "runnerId", "notePath", "connectionId", "guestLinkId"].filter(
    (key) => !state[key]
  );
  if (missing.length > 0) {
    throw new Error(
      `org A ids were not collected, so org B cannot try them: ${missing.join(", ")}`
    );
  }

  // Org B repeats step 2, then steps 3 to 7 with its own model key, PDF, computer and thread.
  state.orgB.jar = await loginWithPassword(consoleUrl, state.orgB.email, state.orgB.password);
  const key = await issueKey(consoleUrl, state.orgB.jar, "journey-b", rememberSecret);
  const recall = await mcpRecall(gatewayUrl, key.token, "journey-b-probe");
  if (recall.status !== 200) {
    throw new Error(`org B key did not work at once (${recall.status})`);
  }
  const repeat = createResults(stage);
  const orgBState = { ...createJourneyState(), orgA: state.orgB };
  await runSteps3To8({
    consoleUrl,
    gatewayUrl,
    ha,
    state: orgBState,
    rememberSecret,
    results: repeat,
    byId,
    includeNetworkCut: false,
  });
  const failed = repeat.steps.filter((step) => step.status !== "pass");
  if (repeat.steps.length !== 5 || failed.length > 0) {
    throw new Error(
      `org B could not repeat steps 3 to 7: ${failed.map((s) => `step ${s.id}: ${s.detail}`).join(" | ")}`
    );
  }

  const listed = await request(`${consoleUrl}/api/managed/runners`, {
    jar: state.orgB.jar,
    origin: consoleUrl,
  });
  const listedIds = runnerIdsFromList(listed.json);
  if (orgBRunnerListLeaksOrgA({ listedIds, orgARunnerId: state.runnerId })) {
    throw new Error("org B runner list included org A's runner id");
  }

  const asOrgB = { jar: state.orgB.jar, origin: consoleUrl };
  const originalUrl = `${consoleUrl}/api/managed/documents/original?notePath=${encodeURIComponent(state.notePath)}`;
  const probes = {
    thread: await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        sessionId: state.sessionA,
        prompt: "cross-org probe",
        providerId: "openai",
        modelId: JOURNEY_MODEL_ID,
      },
      asOrgB
    ),
    runner: await jsonPost(
      `${consoleUrl}/api/managed/runners`,
      { action: "revoke", runnerId: state.runnerId },
      asOrgB
    ),
    file: await request(originalUrl, asOrgB),
    note: await request(`${consoleUrl}/api/managed/documents`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notePath: state.notePath }),
      ...asOrgB,
    }),
    connection: await jsonPost(
      `${consoleUrl}/api/managed/connections`,
      { action: "remove_account", accountId: state.connectionId },
      asOrgB
    ),
    guestLink: await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "revoke_guest_link", sessionId: state.sessionA, linkId: state.guestLinkId },
      asOrgB
    ),
  };
  const allowed = Object.entries(probes).filter(([, res]) => res.status < 400 || res.status >= 500);
  if (allowed.length > 0) {
    throw new Error(
      `org B was not refused: ${allowed.map(([name, res]) => `${name} → ${res.status}`).join(", ")}`
    );
  }

  // A 4xx alone could mean a malformed probe, so check org A still has everything.
  const asOrgA = { jar: state.orgA.jar, origin: consoleUrl };
  const [original, connections, guestLinks] = await Promise.all([
    request(originalUrl, asOrgA),
    request(`${consoleUrl}/api/managed/connections`, asOrgA),
    request(
      `${consoleUrl}/api/managed/agent-chat?sessionId=${encodeURIComponent(state.sessionA)}&guestLinks=1`,
      asOrgA
    ),
  ]);
  const guestLink = (guestLinks.json?.links ?? []).find((row) => row?.linkId === state.guestLinkId);
  if (original.status !== 200) throw new Error(`org A's file is gone (${original.status})`);
  if (!connections.text.includes(state.connectionId)) {
    throw new Error("org A's connection is gone");
  }
  if (guestLink?.status !== "active") throw new Error("org A's guest link was revoked");

  // Also confirm Org B's memory search never returns Org A's note or unique word.
  const crossSearch = await request(
    `${consoleUrl}/api/managed/memory?q=${encodeURIComponent(state.uniqueWord)}`,
    asOrgB
  );
  if (crossSearch.status !== 200) {
    throw new Error(`org B memory search failed (${crossSearch.status})`);
  }
  if (crossSearch.text.includes(state.uniqueWord) || crossSearch.text.includes(state.notePath)) {
    throw new Error("org B memory search leaked org A's note");
  }

  // Free the runner container for the later steps that pair it again.
  const release = await jsonPost(
    `${consoleUrl}/api/managed/runners`,
    { action: "revoke", runnerId: orgBState.runnerId },
    asOrgB
  );
  if (release.status !== 200) {
    throw new Error(`org B could not disconnect its own computer (${release.status})`);
  }
  await waitForRunnerLockout("clawql-journey-runner", 30_000);

  return {
    orgBRepeated: ["2", ...repeat.steps.map((step) => step.id)],
    refused: Object.fromEntries(Object.entries(probes).map(([name, res]) => [name, res.status])),
    orgAKeptEverything: true,
  };
}

/**
 * Provision a teammate inside Org A via the real invite + accept endpoints
 * (`POST /api/managed/team` -> `POST /api/managed/team/accept`).
 */
async function ensureOrgAMember({
  consoleUrl,
  state,
  stateKey,
  label,
  role,
  issueOwnKey,
  rememberSecret,
}) {
  if (state[stateKey]?.jar) return state[stateKey];
  const memberEmail = `${label}-${randomBytes(4).toString("hex")}@journey.example`;
  const inviteRes = await jsonPost(
    `${consoleUrl}/api/managed/team`,
    {
      email: memberEmail,
      name: `Journey ${label}`,
      role,
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
      sendEmail: false,
    },
    { jar: state.orgA.jar, origin: consoleUrl }
  );
  if (inviteRes.status !== 200) {
    throw new Error(`invite ${label} failed ${inviteRes.status}: ${inviteRes.text.slice(0, 300)}`);
  }
  const acceptUrl = inviteRes.json?.acceptUrl ?? "";
  const parsedUrl = acceptUrl ? new URL(acceptUrl, consoleUrl) : null;
  const inviteToken = inviteRes.json?.token ?? parsedUrl?.searchParams.get("token") ?? "";
  const inviteId =
    inviteRes.json?.inviteId ??
    inviteRes.json?.person?.inviteId ??
    parsedUrl?.searchParams.get("invite") ??
    "";
  if (!inviteToken) {
    throw new Error(`invite response did not return an invite token for ${label}`);
  }
  rememberSecret(inviteToken);

  const memberPassword = `JourneyMember_${randomBytes(10).toString("hex")}!`;
  rememberSecret(memberPassword);
  const memberAccount = await signupStandaloneAuthUser(
    memberEmail,
    memberPassword,
    `Journey ${label}`
  );
  const initialJar = await loginWithPassword(consoleUrl, memberAccount.email, memberPassword);

  const acceptRes = await jsonPost(
    `${consoleUrl}/api/managed/team/accept`,
    { token: inviteToken, ...(inviteId ? { inviteId } : {}) },
    { jar: initialJar, origin: consoleUrl }
  );
  if (acceptRes.status !== 200) {
    throw new Error(
      `${label} invite accept failed ${acceptRes.status}: ${acceptRes.text.slice(0, 300)}`
    );
  }
  // Re-login after invite acceptance so JWT reflects the bound app_metadata.org_id & role.
  const memberJar = await loginWithPassword(consoleUrl, memberAccount.email, memberPassword);

  let issuedToken = null;
  if (issueOwnKey) {
    const keyRes = await issueKey(consoleUrl, memberJar, `journey-${label}`, rememberSecret, {
      aiProvider: "openai",
    });
    issuedToken = keyRes.token;
  }

  const resolvedEmail = memberAccount.email ?? memberEmail;
  const teamRes = await request(`${consoleUrl}/api/managed/team`, {
    jar: state.orgA.jar,
    origin: consoleUrl,
  });
  const memberUserId =
    resolveTeamMemberId(teamRes.json, resolvedEmail) ??
    acceptRes.json?.memberTenantId ??
    acceptRes.json?.userId ??
    memberAccount.userId;
  if (!memberUserId) {
    throw new Error(`could not resolve ${label} id from /api/managed/team after invite accept`);
  }
  state[stateKey] = {
    email: resolvedEmail,
    password: memberPassword,
    role,
    userId: memberUserId,
    jar: memberJar,
    key: issuedToken,
  };
  return state[stateKey];
}

async function ensureOrgAMemberB({ consoleUrl, state, rememberSecret }) {
  const memberB = await ensureOrgAMember({
    consoleUrl,
    state,
    stateKey: "memberB",
    label: "member-b",
    role: "billing_admin",
    issueOwnKey: true,
    rememberSecret,
  });
  return memberB;
}

/**
 * An ordinary employee with an API key. Only admins can issue keys, so an employee
 * holds one only if they were an admin when it was issued. Member C is made billing
 * admin, issues the key, and is made an ordinary member again before any check runs.
 */
async function ensureOrgAMemberC({ consoleUrl, state, rememberSecret }) {
  if (state.memberC?.key) return state.memberC;
  const memberC = await ensureOrgAMember({
    consoleUrl,
    state,
    stateKey: "memberC",
    label: "member-c",
    role: "member",
    issueOwnKey: false,
    rememberSecret,
  });
  const changeRole = async (role) => {
    const res = await jsonPost(
      `${consoleUrl}/api/managed/team`,
      { action: "change_role", memberTenantId: memberC.userId, role },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (res.status !== 200 || res.json?.role !== role) {
      throw new Error(`Member C role → ${role} failed ${res.status}: ${res.text.slice(0, 200)}`);
    }
    memberC.jar = await loginWithPassword(consoleUrl, memberC.email, memberC.password);
  };
  await changeRole("billing_admin");
  const issued = await issueKey(consoleUrl, memberC.jar, "journey-member-c", rememberSecret, {
    aiProvider: "openai",
  });
  await changeRole("member");
  memberC.key = issued.token;
  return memberC;
}

async function removeMemberAndVerify({
  consoleUrl,
  gatewayUrl,
  state,
  member,
  label,
  containerName,
}) {
  const removed = await jsonPost(
    `${consoleUrl}/api/managed/team`,
    { action: "remove", memberTenantId: member.userId, privateItems: "delete" },
    { jar: state.orgA.jar, origin: consoleUrl }
  );
  const statusAs = async (jar) =>
    (await request(`${consoleUrl}/api/managed/documents`, { jar, origin: consoleUrl })).status;
  const sessionStatus = await statusAs(member.jar);
  const keyStatus = await mcpRecallStatus(gatewayUrl, member.key, "post-removal");
  const { locked: runnerLocked } = await waitForRunnerLockout(containerName, 30_000);
  const freshJar = new CookieJar();
  const signIn = await jsonPost(
    `${consoleUrl}/api/auth/login`,
    { email: member.email, password: member.password },
    { jar: freshJar, origin: consoleUrl }
  );
  const freshSignInStatus = signIn.status === 200 ? await statusAs(freshJar) : signIn.status;
  const verdict = memberRemovalVerified({
    removeStatus: removed.status,
    sessionStatus,
    freshSignInStatus,
    keyStatus,
    runnerLocked,
  });
  if (!verdict.ok) {
    throw new Error(`${label} removal checks failed: ${verdict.failures.join(" | ")}`);
  }
  return {
    removedUserId: member.userId,
    sessionStatus,
    freshSignInStatus,
    keyStatus,
    runnerLocked,
  };
}

/** Look for Member A's private document as a teammate, on every surface. */
async function probePrivateDocAs({ consoleUrl, gatewayUrl, state, member, label }) {
  const as = { jar: member.jar, origin: consoleUrl };
  const chatDone = await askCloudModel({
    consoleUrl,
    jar: member.jar,
    prompt: privateDocPrompt(),
  });

  const word = encodeURIComponent(state.privateWord);
  const pages = {
    search: await request(`${consoleUrl}/api/managed/memory?q=${word}`, as),
    uploads: await request(`${consoleUrl}/api/managed/memory?view=uploads`, as),
    documentSearch: await request(`${consoleUrl}/api/managed/documents?q=${word}`, as),
    documents: await request(`${consoleUrl}/api/managed/documents`, as),
  };
  for (const [name, res] of Object.entries(pages)) {
    if (res.status !== 200) throw new Error(`${label} ${name} request failed (${res.status})`);
  }
  const original = await request(
    `${consoleUrl}/api/managed/documents/original?notePath=${encodeURIComponent(state.privateNotePath)}`,
    as
  );
  // The same key must find org A's shared PDF, or an empty private result proves nothing.
  const shared = await mcpRecall(gatewayUrl, member.key, "secret page two word");
  if (!toolResultText(shared.body).includes(state.uniqueWord)) {
    throw new Error(`${label}'s key could not recall the shared PDF, so MCP was not checked`);
  }
  const mcp = await mcpRecall(gatewayUrl, member.key, "private Member A document");
  if (mcp.status !== 200) throw new Error(`${label} memory_recall failed (${mcp.status})`);

  const leaks = privateDocLeakFindings({
    privateWord: state.privateWord,
    privateNotePath: state.privateNotePath,
    chatPayload: JSON.stringify(chatDone),
    searchPayload: `${pages.search.text}\n${pages.uploads.text}`,
    documentsPayload: `${pages.documentSearch.text}\n${pages.documents.text}`,
    originalStatus: original.status,
    mcpPayload: JSON.stringify(mcp.body ?? {}),
  });
  if (leaks.length > 0) {
    throw new Error(`${label} reached Member A's private document via: ${leaks.join(", ")}`);
  }
  return {
    chatReply: finishedAssistantReplyText(chatDone),
    original: original.status,
    mcp: mcp.status,
    sharedPdfFound: true,
  };
}

/**
 * Run Steps 1 through 18 against a given console + gateway target.
 * Reused directly by Step 20 under two consoles + two gateways behind Caddy.
 */
async function runSteps1To18({
  consoleUrl,
  gatewayUrl,
  ha = false,
  results,
  catalog,
  byId,
  state,
  secretsUsed,
  consoleContainers = ["clawql-journey-console"],
  gatewayContainers = ["clawql-journey-gateway"],
}) {
  const rememberSecret = makeSecretTracker(secretsUsed);

  const ok1 = await runStep(results, byId["1"], async () => {
    const startedBefore = (
      await docker(["inspect", "-f", "{{.State.StartedAt}}", consoleContainers[0]])
    ).stdout.trim();
    state.orgA = await signupOrg(consoleUrl, "a", rememberSecret);
    state.orgB = await signupOrg(consoleUrl, "b", rememberSecret);
    const startedAfter = (
      await docker(["inspect", "-f", "{{.State.StartedAt}}", consoleContainers[0]])
    ).stdout.trim();
    if (startedBefore !== startedAfter) {
      throw new Error(
        `console container restarted during step 1 (${startedBefore} -> ${startedAfter})`
      );
    }
    return {
      orgA: state.orgA.email,
      orgB: state.orgB.email,
      plan: signupPlanUntilT48Approved(),
      restarted: false,
    };
  });
  if (!ok1) {
    markRemainingNotRun(
      results,
      catalog.filter((s) => s.id !== "1"),
      "step 1 failed; later steps were not run"
    );
    return { step1Passed: false };
  }

  await runStep(results, byId["2"], async () => {
    const issued = await issueKey(consoleUrl, state.orgA.jar, "journey-a", rememberSecret);
    state.keyA = issued.token;
    const recall = await mcpRecall(gatewayUrl, issued.token, "journey-key-probe");
    if (recall.status === 401) {
      throw new Error(
        `new org key rejected immediately: ${JSON.stringify(recall.body).slice(0, 300)}`
      );
    }
    return { status: recall.status };
  });

  await runSteps3To8({
    consoleUrl,
    gatewayUrl,
    ha,
    state,
    rememberSecret,
    results,
    byId,
  });

  await runStep(results, byId["9"], async () => {
    await docker(["stop", "-t", "1", "clawql-journey-runner"]);
    // RUNNER_ONLINE_WINDOW_MS is 45s; wait until the server genuinely marks the runner offline.
    let sawOffline = false;
    const offlineDeadline = Date.now() + 70_000;
    try {
      while (Date.now() < offlineDeadline) {
        try {
          const listed = await request(`${consoleUrl}/api/managed/runners`, {
            jar: state.orgA.jar,
            origin: consoleUrl,
          });
          const row = (listed.json?.runners ?? []).find(
            (r) => !state.runnerId || r?.id === state.runnerId
          );
          if (row && row.online === false) {
            sawOffline = true;
            break;
          }
        } catch {
          // Retry transient poll failures.
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    } finally {
      await docker(["start", "clawql-journey-runner"]);
      await docker([
        "exec",
        "-d",
        "clawql-journey-runner",
        "sh",
        "-c",
        "exec ontologiql runner up --no-sandbox >> /tmp/runner-up.log 2>&1",
      ]);
    }
    if (!sawOffline) {
      throw new Error("stopped runner was not marked online: false within 70 seconds");
    }
    let backOnline = false;
    const onlineDeadline = Date.now() + 30_000;
    while (Date.now() < onlineDeadline) {
      try {
        const listed = await request(`${consoleUrl}/api/managed/runners`, {
          jar: state.orgA.jar,
          origin: consoleUrl,
        });
        const row = (listed.json?.runners ?? []).find(
          (r) => !state.runnerId || r?.id === state.runnerId
        );
        if (row && row.online === true) {
          backOnline = true;
          break;
        }
      } catch {
        // Retry transient poll failures.
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!backOnline) {
      throw new Error("restarted runner did not return online within 30 seconds");
    }
    return { sawOffline: true, backOnline: true };
  });

  await runStep(results, byId["10"], async () => {
    const listed = await request(`${consoleUrl}/api/managed/runners`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    const runnerId = state.runnerId ?? runnerIdsFromList(listed.json)[0];
    if (!runnerId) throw new Error("no runner id to disconnect");
    state.runnerId = runnerId;
    const revoke = await jsonPost(
      `${consoleUrl}/api/managed/runners`,
      { action: "revoke", runnerId },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (revoke.status !== 200) {
      throw new Error(`disconnect failed ${revoke.status}: ${revoke.text.slice(0, 300)}`);
    }
    const { locked, lastOutput } = await waitForRunnerLockout("clawql-journey-runner", 30_000);
    if (!locked) {
      throw new Error(
        `runner did not print the disconnected message within 30 seconds: ${lastOutput.slice(0, 300)}`
      );
    }
    return { runnerId };
  });

  await runStep(results, byId["11"], () =>
    orgBRepeatAndCrossCheck({ consoleUrl, gatewayUrl, ha, byId, state, rememberSecret })
  );

  // Step 12 (T44): real image-only scanned PDF + real Word (.docx) with heading & page sources.
  await runStep(results, byId["12"], async () => {
    const scanBytes = buildScanPdf(state.scanWord);
    if (!isImageOnlyScanPdf(scanBytes)) {
      throw new Error("journey scan PDF is not an image-only scan fixture");
    }
    const scanUpload = await uploadDocumentFile(
      consoleUrl,
      state.orgA.jar,
      scanBytes,
      "journey-scan.pdf",
      "application/pdf"
    );
    if (scanUpload.status !== 202 && scanUpload.status !== 200) {
      throw new Error(`scan upload failed ${scanUpload.status}: ${scanUpload.text.slice(0, 300)}`);
    }
    const scanJobId = scanUpload.json?.jobs?.[0]?.id;
    if (!scanJobId) {
      throw new Error(
        `scan upload did not return a T44 document job id: ${scanUpload.text.slice(0, 200)}`
      );
    }
    const scanJob = await waitForDocumentJobReady(consoleUrl, state.orgA.jar, scanJobId);

    const docxHeading = "Journey Findings";
    const docxBytes = buildJourneyDocx(state.docxWord, docxHeading);
    if (!isRealDocx(docxBytes)) {
      throw new Error("journey Word file is not a real .docx");
    }
    const wordUpload = await uploadDocumentFile(
      consoleUrl,
      state.orgA.jar,
      docxBytes,
      "journey.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    if (wordUpload.status !== 202 && wordUpload.status !== 200) {
      throw new Error(`Word upload failed ${wordUpload.status}: ${wordUpload.text.slice(0, 300)}`);
    }
    const wordJobId = wordUpload.json?.jobs?.[0]?.id;
    if (!wordJobId) {
      throw new Error(
        `Word upload did not return a T44 document job id: ${wordUpload.text.slice(0, 200)}`
      );
    }
    const wordJob = await waitForDocumentJobReady(consoleUrl, state.orgA.jar, wordJobId);

    // Verify Documents page lists both files and serves the scan's page picture.
    const docsPage = await request(`${consoleUrl}/api/managed/documents`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    if (docsPage.status !== 200) {
      throw new Error(
        `Documents page API failed ${docsPage.status}: ${docsPage.text.slice(0, 200)}`
      );
    }
    const scanNotePath = scanJob.notePath;
    {
      const pageImg = await request(
        `${consoleUrl}/api/managed/documents/original?notePath=${encodeURIComponent(scanNotePath)}&pageImage=1`,
        { jar: state.orgA.jar, origin: consoleUrl }
      );
      if (pageImg.status !== 200) {
        throw new Error(`scan page 1 picture not served (${pageImg.status})`);
      }
    }

    const cloudSessionId = state.noComputerSessionId ?? state.sessionA;
    if (!wordJob.notePath || !scanJob.notePath) throw new Error("document job has no note path");
    await askCloudModel({
      consoleUrl,
      jar: state.orgA.jar,
      sessionId: cloudSessionId,
      prompt: "What does the Word file say under Journey Findings? Quote the answer word.",
      attachedNotePaths: [wordJob.notePath],
      expectText: [state.docxWord],
      source: { notePath: wordJob.notePath, location: `Heading: ${docxHeading}` },
    });
    await askCloudModel({
      consoleUrl,
      jar: state.orgA.jar,
      sessionId: cloudSessionId,
      prompt: "What text was read from the uploaded scanned PDF? Quote it.",
      attachedNotePaths: [scanJob.notePath],
      expectText: [state.scanWord],
      source: { notePath: scanJob.notePath, page: 1 },
    });
    return {
      scanJobId,
      wordJobId,
      scanNotePath: scanJob.notePath ?? null,
      wordNotePath: wordJob.notePath ?? null,
    };
  });

  // Step 13 (T43): Member A keeps a document private -> neither Member B (billing_admin)
  // nor Member C (ordinary employee `member`) can find it in chat, search, Documents page,
  // original download, or MCP memory_recall. Also verifies Member C cannot change billing
  // or remove team members.
  await runStep(results, byId["13"], async () => {
    const memberB = await ensureOrgAMemberB({ consoleUrl, state, rememberSecret });
    const memberC = await ensureOrgAMemberC({ consoleUrl, state, rememberSecret });

    const privatePdf = buildTwoPagePdf({
      page1: `Private Member A document. Secret private word is ${state.privateWord}.`,
      page2: "Private page two.",
    });
    const privUpload = await uploadMemoryFile(
      consoleUrl,
      state.orgA.jar,
      privatePdf,
      "member-a-private.pdf",
      "application/pdf",
      { visibility: "private" }
    );
    if (privUpload.status !== 200) {
      throw new Error(
        `Member A private upload failed ${privUpload.status}: ${privUpload.text.slice(0, 300)}`
      );
    }
    state.privateNotePath = privUpload.json?.notePath ?? privUpload.json?.upload?.notePath ?? null;
    if (!state.privateNotePath) throw new Error("private upload did not return a note path");

    // Confirm Member A CAN read their own private document.
    const memberASearch = await request(
      `${consoleUrl}/api/managed/memory?q=${encodeURIComponent(state.privateWord)}`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (memberASearch.status !== 200 || !memberASearch.text.includes(state.privateWord)) {
      throw new Error("Member A could not find their own private document in search");
    }
    const memberAOrig = await request(
      `${consoleUrl}/api/managed/documents/original?notePath=${encodeURIComponent(state.privateNotePath)}`,
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (memberAOrig.status !== 200) {
      throw new Error(`Member A could not download their own private PDF (${memberAOrig.status})`);
    }

    const adminProbe = await probePrivateDocAs({
      consoleUrl,
      gatewayUrl,
      state,
      member: memberB,
      label: "Member B (billing_admin)",
    });

    const memberCBilling = await jsonPost(
      `${consoleUrl}/api/managed/billing/portal`,
      { returnUrl: `${consoleUrl}/usage` },
      { jar: memberC.jar, origin: consoleUrl }
    );
    const memberCSettings = await jsonPost(
      `${consoleUrl}/api/managed/settings`,
      { name: "Unauthorized Rename" },
      { jar: memberC.jar, origin: consoleUrl }
    );
    const memberCRemove = await jsonPost(
      `${consoleUrl}/api/managed/team`,
      { action: "remove", memberTenantId: memberB.userId },
      { jar: memberC.jar, origin: consoleUrl }
    );
    const memberCIssueKey = await jsonPost(
      `${consoleUrl}/api/managed/keys`,
      { name: "unauthorized-member-c-key" },
      { jar: memberC.jar, origin: consoleUrl }
    );
    const memberCRoles = ordinaryMemberRestrictionsVerified({
      billingStatus: memberCBilling.status,
      settingsStatus: memberCSettings.status,
      removeMemberStatus: memberCRemove.status,
      issueKeyStatus: memberCIssueKey.status,
    });
    if (!memberCRoles.ok) {
      throw new Error(`Member C role restrictions failed: ${memberCRoles.failures.join(" | ")}`);
    }

    const employeeProbe = await probePrivateDocAs({
      consoleUrl,
      gatewayUrl,
      state,
      member: memberC,
      label: "Member C (member)",
    });

    return {
      privateNotePath: state.privateNotePath,
      surfacesChecked: [
        "chat",
        "search",
        "documents_page",
        "documents_original",
        "mcp_memory_recall",
      ],
      billingAdmin: adminProbe,
      employee: {
        ...employeeProbe,
        refused: {
          billing: memberCBilling.status,
          settings: memberCSettings.status,
          removeMember: memberCRemove.status,
          issueKey: memberCIssueKey.status,
        },
        apiKey: "issued while briefly billing admin, before being made an ordinary member again",
      },
    };
  });

  // Step 14 (T45): Audit log is made to fail -> approval is refused and nothing runs,
  // while rejecting still works.
  await runStep(results, byId["14"], async () => {
    // Step 10 disconnected the runner; re-pair cleanly so we test a real remote runner approval.
    const repaired = await pairAndStartRunner({
      consoleUrl,
      jar: state.orgA.jar,
      ha,
      rememberSecret,
      label: "journey-runner-t45",
    });
    state.runnerId = repaired.runnerId;
    state.projectId = repaired.projectId ?? state.projectId;

    const sideEffectFile = "journey-audit-fail.txt";
    const claudeModelId =
      state.claudeModelId ??
      (await resolveCodingAgentModelId(consoleUrl, state.orgA.jar, "claude"));
    const turn = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt: `Create a file named ${sideEffectFile} with the text audit-fail-check.`,
        providerId: "claude",
        modelId: claudeModelId,
        runnerId: state.runnerId,
        ...(state.projectId ? { projectId: state.projectId } : {}),
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (turn.status !== 200) {
      throw new Error(
        `step 14 coding-agent turn failed ${turn.status}: ${turn.text.slice(0, 300)}`
      );
    }
    const auditSessionId = turn.json?.session?.id ?? state.sessionA;
    const pending = await waitForPending(consoleUrl, state.orgA.jar, { sessionId: auditSessionId });
    // Obtain WebAuthn approval proof before breaking audit so allow-once reaches auditRequired().
    const preApprovalProof = await prepareApprovalProof({
      consoleUrl,
      jar: state.orgA.jar,
      org: state.orgA,
      permissionId: pending.id,
    });

    let faultMode = "unknown";
    let allowRes;
    let rejectRes;
    let stillPending = false;
    let sideEffectAfterAllow = false;
    let sideEffectAfterReject = false;

    try {
      const injected = await injectAuditLogFailure({ consoleContainers });
      faultMode = injected.mode;

      allowRes = await decidePermission({
        consoleUrl,
        jar: state.orgA.jar,
        org: state.orgA,
        permission: pending,
        decision: "allow-once",
        preApprovalProof,
      });

      const sessionsAfterAllow = await request(`${consoleUrl}/api/managed/agent-chat`, {
        jar: state.orgA.jar,
        origin: consoleUrl,
      });
      stillPending = Boolean(
        (sessionsAfterAllow.json?.sessions ?? []).find(
          (row) => row?.pendingPermission?.id === pending.id
        )
      );
      sideEffectAfterAllow = await runnerHasFile(sideEffectFile);

      const allowCheck = auditFailureApprovalRefused({
        allowStatus: allowRes.status,
        allowBody: allowRes.text,
        stillPending,
        sideEffectFilePresent: sideEffectAfterAllow,
      });
      if (!allowCheck.ok) {
        throw new Error(
          `T45 fail-closed approval failed: ${allowCheck.failures.join(" | ")} (status=${allowRes.status}, body=${allowRes.text.slice(0, 200)})`
        );
      }

      // While audit is STILL broken, rejecting must still succeed.
      rejectRes = await decidePermission({
        consoleUrl,
        jar: state.orgA.jar,
        org: state.orgA,
        permission: pending,
        decision: "reject-once",
      });
      sideEffectAfterReject = await runnerHasFile(sideEffectFile);
      const rejectCheck = auditFailureRejectSucceeded({
        rejectStatus: rejectRes.status,
        sideEffectFilePresent: sideEffectAfterReject,
      });
      if (!rejectCheck.ok) {
        throw new Error(`T45 reject while audit down failed: ${rejectCheck.failures.join(" | ")}`);
      }
    } finally {
      await restoreAuditLog({ consoleContainers });
    }

    // Confirm audit chain recovers cleanly after restoration.
    const verify = await jsonPost(
      `${consoleUrl}/api/managed/audit`,
      { action: "verify_chain" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (!auditChainVerified(verify.status, verify.json)) {
      throw new Error(
        `audit verify_chain after recovery did not verify (${verify.status}): ${verify.text.slice(0, 200)}`
      );
    }

    return {
      faultMode,
      allowStatus: allowRes.status,
      rejectStatus: rejectRes.status,
      stillPendingAfterAllow: stillPending,
      verifyStatus: verify.status,
    };
  });

  await runStep(results, byId["15"], async () => {
    const threadId = hostedLockThreadId({ noComputerSessionId: state.noComputerSessionId });
    const consoleCtr = consoleContainers[0];
    const before = await dockerCapture(["top", consoleCtr]);
    const t01ActionExtras = {
      pty_decide: { decision: "allow-once" },
      pty_input: { data: "id\n" },
      write_workspace_file: { path: "probe.txt", content: "probe" },
      revert_turn: { checkpointRef: "cp_probe" },
    };
    const failures = [];
    for (const action of T01_BLOCKED_POST_ACTIONS) {
      const res = await jsonPost(
        `${consoleUrl}/api/managed/agent-chat`,
        { action, sessionId: threadId, ...(t01ActionExtras[action] ?? {}) },
        { jar: state.orgA.jar, origin: consoleUrl }
      );
      if (res.status !== 409 || res.json?.code !== "hosted_execution_blocked") {
        failures.push(`${action} → ${res.status} ${String(res.text).slice(0, 80)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`hosted blocked actions were not refused: ${failures.join(" | ")}`);
    }
    const after = await dockerCapture(["top", consoleCtr]);
    if (before.commandFailed || after.commandFailed) {
      throw new Error(
        `could not list console processes: ${(after.output || before.output).slice(0, 200)}`
      );
    }
    const unexpected = after.output
      .split("\n")
      .filter((line) => /\b(claude|codex|cursor-agent|openclaw)\b/i.test(line));
    if (unexpected.length > 0) {
      throw new Error(`unexpected process ran in the console container: ${unexpected.join(" | ")}`);
    }
    return {
      refused: T01_BLOCKED_POST_ACTIONS.length,
      threadId,
    };
  });

  // Step 16: Removing both an admin (Member B) AND an ordinary employee (Member C)
  // immediately revokes each person's sessions, paired runner, and API keys.
  await runStep(results, byId["16"], async () => {
    const memberB = await ensureOrgAMemberB({ consoleUrl, state, rememberSecret });
    const memberC = await ensureOrgAMemberC({ consoleUrl, state, rememberSecret });

    // Pair Member B's runner and Member C's runner (both zero published/exposed ports).
    const memberBPaired = await pairAndStartRunner({
      consoleUrl,
      jar: memberB.jar,
      ha,
      profile: "runner-member-b",
      serviceName: "runner-member-b",
      containerName: "clawql-journey-runner-member-b",
      label: "journey-runner-member-b",
      rememberSecret,
    });
    state.memberBRunnerId = memberBPaired.runnerId;

    const memberCPaired = await pairAndStartRunner({
      consoleUrl,
      jar: memberC.jar,
      ha,
      profile: "runner-member-c",
      serviceName: "runner-member-c",
      containerName: "clawql-journey-runner-member-c",
      label: "journey-runner-member-c",
      rememberSecret,
    });
    state.memberCRunnerId = memberCPaired.runnerId;

    // Confirm session + API key work BEFORE removal for both Member B and Member C.
    for (const [label, jar, key] of [
      ["Member B (billing_admin)", memberB.jar, memberB.key],
      ["Member C (member)", memberC.jar, memberC.key],
    ]) {
      const preSession = await request(`${consoleUrl}/api/managed/agent-chat`, {
        jar,
        origin: consoleUrl,
      });
      if (preSession.status !== 200) {
        throw new Error(`${label} session was not active before removal (${preSession.status})`);
      }
      const preKeyStatus = await mcpRecallStatus(gatewayUrl, key, `${label}-pre-removal`);
      if (preKeyStatus !== 200) {
        throw new Error(`${label} API key was not active before removal (${preKeyStatus})`);
      }
    }

    // The ordinary employee goes first, so an admin's removal cannot mask a failure.
    const employee = await removeMemberAndVerify({
      consoleUrl,
      gatewayUrl,
      state,
      member: memberC,
      label: "Member C (member)",
      containerName: "clawql-journey-runner-member-c",
    });
    const billingAdmin = await removeMemberAndVerify({
      consoleUrl,
      gatewayUrl,
      state,
      member: memberB,
      label: "Member B (billing_admin)",
      containerName: "clawql-journey-runner-member-b",
    });
    return { employee, billingAdmin };
  });

  // Step 17: Org A is deleted -> search the whole disk and database for the unique
  // canary word from Org A's uploaded PDF -> finds nothing apart from approved kept audit records.
  await runStep(results, byId["17"], async () => {
    // Re-authenticate Org A so the 5-minute fresh-sign-in rule (ORG_DELETE_FRESH_SIGN_IN_SECONDS)
    // is satisfied even after long earlier steps (60s network cut + 45s runner offline window).
    if (state.orgA?.email && state.orgA?.password) {
      state.orgA.jar = await loginWithPassword(consoleUrl, state.orgA.email, state.orgA.password);
    }
    const challengeRes = await jsonPost(
      `${consoleUrl}/org/delete`,
      { action: "delete_challenge" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (challengeRes.status !== 200) {
      throw new Error(
        `org delete challenge failed ${challengeRes.status}: ${challengeRes.text.slice(0, 300)}`
      );
    }
    if (typeof state.orgA.signPasskeyChallenge !== "function") {
      throw new Error(
        "Org A has no registered WebAuthn authenticator to sign the /org/delete challenge; the journey refuses e2e_passkey bypasses."
      );
    }
    const assertionResponse = await state.orgA.signPasskeyChallenge(challengeRes.json);
    const delRes = await jsonPost(
      `${consoleUrl}/org/delete`,
      {
        approvalProof: {
          method: "webauthn",
          response: assertionResponse,
        },
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (delRes.status !== 200 || delRes.json?.status !== "completed") {
      throw new Error(
        `org A deletion did not complete (${delRes.status}): ${delRes.text.slice(0, 300)}`
      );
    }

    const diskScan = await scanContainersDiskForCanary(state.uniqueWord, [
      ...consoleContainers,
      ...gatewayContainers,
    ]);
    const dbScan = await scanPostgresForCanary(state.uniqueWord);

    const verdict = orgDeletionCanaryLeaks({
      canary: state.uniqueWord,
      scannedDiskRoots: diskScan.scannedRoots,
      scannedDbTables: dbScan.scannedTables,
      diskMatches: diskScan.diskMatches,
      unreadablePaths: diskScan.unreadablePaths,
      dbTableMatches: dbScan.matches.map((m) => m.table),
    });
    if (!verdict.ok) {
      throw new Error(`org deletion canary scan failed: ${verdict.failures.join(" | ")}`);
    }
    return {
      deletionRef: delRes.json?.deletionRef ?? null,
      scannedDiskRoots: diskScan.scannedRoots,
      scannedDbTables: dbScan.scannedTables,
      approvedAuditHits: {
        disk: diskScan.diskMatches,
        db: dbScan.matches,
      },
    };
  });

  await runStep(results, byId["18"], async () => {
    const logParts = [];
    for (const ctr of [...consoleContainers, ...gatewayContainers]) {
      logParts.push(await containerLogs(ctr));
    }
    const logs = logParts.join("\n");
    if (secretsUsed.length === 0) {
      throw new Error(
        "no tokens, keys or codes were collected, so the log search was not a real check"
      );
    }
    const leaked = secretsUsed.filter((secret) => logs.includes(secret));
    if (leaked.length > 0) {
      throw new Error(`log leak of ${leaked.length} secret(s)`);
    }
    return {
      secretsChecked: secretsUsed.length,
      containersChecked: [...consoleContainers, ...gatewayContainers],
      sample: redactSecrets(logs.slice(0, 80), secretsUsed),
    };
  });

  return { step1Passed: true };
}

async function bootChecks(consoleUrl, gatewayUrl) {
  const home = await request(`${consoleUrl}/`);
  if (home.status >= 500) throw new Error(`console home returned ${home.status}`);
  const gw = await request(`${gatewayUrl}/mcp`, { method: "POST" });
  if (gw.status === 0) throw new Error("gateway /mcp is not reachable");
  const bootEvidence = `${await assertE2e404(consoleUrl)}; gateway /mcp → ${gw.status}`;
  await assertContainerNoHarness("clawql-journey-console");
  await assertContainerNoHarness("clawql-journey-gateway");
  return bootEvidence;
}

/** A hosted gateway must refuse to start without the secret that hashes rate-limit keys. */
async function requireRateLimitSecretAtStart(container) {
  const { stdout } = await docker(["inspect", "--format", "{{json .Config.Env}}", container]);
  const env = JSON.parse(stdout).filter(
    (entry) => !entry.startsWith("CLAWQL_RATE_LIMIT_HMAC_SECRET=")
  );
  const name = "clawql-journey-gateway-no-secret";
  await dockerCapture(["rm", "-f", name]);
  try {
    await docker([
      "run",
      "-d",
      "--name",
      name,
      "--user",
      "1000:1000",
      "--network",
      "clawql-launch-journey_default",
      ...env.flatMap((entry) => ["-e", entry]),
      productImages[1],
    ]);
    const deadline = Date.now() + 60_000;
    let running = true;
    while (running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      const state = await docker(["inspect", "--format", "{{.State.Running}}", name]);
      running = state.stdout.trim() === "true";
    }
    const logs = await containerLogs(name);
    if (running || !logs.includes("CLAWQL_RATE_LIMIT_HMAC_SECRET")) {
      throw new Error(`gateway started without CLAWQL_RATE_LIMIT_HMAC_SECRET (running=${running})`);
    }
  } finally {
    await dockerCapture(["rm", "-f", name]);
  }
}

/** One MCP session through the load balancer, used by its owner and by other people. */
async function checkMcpSessionsOnBothGateways({ state, rememberSecret }) {
  const gateways = ["gateway:8080", "gateway-2:8080"];
  const key = async (jar, name) => (await issueKey(haConsoleUrl, jar, name, rememberSecret)).token;
  const owner = await key(state.orgB.jar, "session-owner");
  const sameCompany = await key(state.orgB.jar, "session-other-key");
  const orgC = await signupOrg(haConsoleUrl, "c", rememberSecret);
  const otherCompany = await key(orgC.jar, "session-org-c");

  const session = await mcpInitialize(haGatewayUrl, owner);
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
  const repeat = async (times, fn) => {
    const calls = [];
    for (let i = 0; i < times; i++) calls.push(await fn());
    return calls.map(({ status, upstream }) => ({ status, upstream }));
  };
  const strangerCalls = [];
  for (const [who, token] of [
    ["another key in the same company", sameCompany],
    ["another company", otherCompany],
  ]) {
    for (const method of ["POST", "GET", "DELETE"]) {
      const body = method === "POST" ? list : undefined;
      const calls = await repeat(4, () => session.send(method, body, token));
      strangerCalls.push(...calls.map((call) => ({ who, method, ...call })));
    }
  }
  const ownerCalls = await repeat(10, () => session.send("POST", list));
  const closed = await session.send("DELETE");
  if (closed.status !== 200) throw new Error(`closing the MCP session failed (${closed.status})`);
  const afterClose = await repeat(4, () => session.send("POST", list));

  const verdict = mcpSessionsShared({ ownerCalls, strangerCalls, gateways, afterClose });
  if (!verdict.ok) {
    throw new Error(`MCP sessions on two gateways: ${verdict.failures.join(" | ")}`);
  }
  const statuses = (calls) => [...new Set(calls.map((call) => call.status))];
  return {
    ownUser: { requests: ownerCalls.length, statuses: statuses(ownerCalls), gateways },
    otherPeople: { requests: strangerCalls.length, statuses: statuses(strangerCalls) },
    afterClose: statuses(afterClose),
  };
}

/**
 * Step 20 (T31): Boot two consoles + two gateways behind Caddy, verify both
 * replicas serve traffic, and replay steps 1-18 cleanly.
 */
async function runStep20HaReplay({ byId, catalog }) {
  await execFileAsync(
    "docker",
    [
      "compose",
      "-f",
      composeFile,
      "-f",
      haComposeFile,
      "up",
      "-d",
      "console",
      "gateway-2",
      "console-2",
      "caddy-lb",
    ],
    { env: process.env }
  );

  await waitForHttpReady(`${haConsoleUrl}/`);
  await waitForHttpReady(`${haGatewayUrl}/mcp`, { method: "POST", body: {} });
  await assertE2e404(haConsoleUrl);
  for (const ctr of [
    "clawql-journey-console",
    "clawql-journey-console-2",
    "clawql-journey-gateway",
    "clawql-journey-gateway-2",
  ]) {
    await assertContainerNoHarness(ctr);
  }

  const consoleUpstreams = await probeUpstreams(`${haConsoleUrl}/`, { count: 8 });
  const gatewayUpstreams = await probeUpstreams(`${haGatewayUrl}/mcp`, {
    count: 8,
    method: "POST",
    body: {},
  });
  const consoleCheck = bothReplicasServed(consoleUpstreams, ["console:3040", "console-2:3040"]);
  const gatewayCheck = bothReplicasServed(gatewayUpstreams, ["gateway:8080", "gateway-2:8080"]);

  const replayResults = createResults(stage);
  const replayState = createJourneyState();
  const replaySecrets = [];
  await runSteps1To18({
    consoleUrl: haConsoleUrl,
    gatewayUrl: haGatewayUrl,
    ha: true,
    results: replayResults,
    catalog: catalog.filter((s) => Number(s.id) <= 18),
    byId,
    state: replayState,
    secretsUsed: replaySecrets,
    consoleContainers: ["clawql-journey-console", "clawql-journey-console-2"],
    gatewayContainers: ["clawql-journey-gateway", "clawql-journey-gateway-2"],
  });

  const verdict = haReplayPassed({
    consoleCheck,
    gatewayCheck,
    replaySteps: replayResults.steps,
  });
  if (!verdict.ok) {
    throw new Error(`HA replay failed: ${verdict.failures.join(" | ")}`);
  }
  const mcpSessions = await checkMcpSessionsOnBothGateways({
    state: replayState,
    rememberSecret: makeSecretTracker(replaySecrets),
  });
  await requireRateLimitSecretAtStart("clawql-journey-gateway-2");
  return {
    mcpSessions,
    gatewayNeedsRateLimitSecret: true,
    consoleUpstreams: consoleCheck.seen,
    gatewayUpstreams: gatewayCheck.seen,
    replayedSteps: replayResults.steps.length,
  };
}

/**
 * Step 21: Rolling deploy of `console-v2` behind Caddy while active turns
 * (steps 3-8) are in flight -> zero lost messages, zero failed turns.
 */
async function runStep21RollingDeploy({ byId }) {
  await execFileAsync(
    "docker",
    [
      "compose",
      "-f",
      composeFile,
      "-f",
      haComposeFile,
      "up",
      "-d",
      "console",
      "gateway",
      "gateway-2",
      "caddy-lb",
    ],
    { env: process.env }
  );
  await reloadCaddyConfig("/etc/caddy/Caddyfile.deploy-v1");
  await waitForHttpReady(`${haConsoleUrl}/`);

  const preUpstreams = await probeUpstreams(`${haConsoleUrl}/`, { count: 4 });

  const deployResults = createResults(stage);
  const deployState = createJourneyState();
  const deploySecrets = [];
  const rememberSecret = makeSecretTracker(deploySecrets);

  // Sign up fresh org A for the rolling deploy run (reuses step 1 rules).
  deployState.orgA = await signupOrg(haConsoleUrl, "deploy-a", rememberSecret);

  let triggerDeploy;
  const deployTriggered = new Promise((resolve) => {
    triggerDeploy = resolve;
  });

  const deployTask = (async () => {
    await deployTriggered;
    // Spin up console-v2 alongside console (v1) during active turns.
    await execFileAsync(
      "docker",
      [
        "compose",
        "-f",
        composeFile,
        "-f",
        haComposeFile,
        "--profile",
        "deploy",
        "up",
        "-d",
        "console-v2",
      ],
      { env: process.env }
    );
    await assertContainerNoHarness("clawql-journey-console-v2");
    // Wait for console-v2 readiness internally before shifting traffic.
    let v2Ready = false;
    for (let i = 0; i < 90; i++) {
      const check = await dockerCapture([
        "exec",
        "clawql-journey-console-v2",
        "node",
        "-e",
        'Promise.all([fetch("http://127.0.0.1:3040/"), fetch("http://127.0.0.1:3040/api/e2e/control")]).then(([home, e2e])=>process.exit(home.status<500 && e2e.status===404 ? 0 : 1)).catch(()=>process.exit(1))',
      ]);
      if (!check.commandFailed) {
        v2Ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!v2Ready) {
      throw new Error(
        "console-v2 did not become ready with /api/e2e/control -> 404 before cutover"
      );
    }
    // Zero-downtime overlap (both v1 and v2), then cutover to v2 only, then stop v1.
    await reloadCaddyConfig("/etc/caddy/Caddyfile.deploy-both");
    await new Promise((r) => setTimeout(r, 2000));
    await reloadCaddyConfig("/etc/caddy/Caddyfile.deploy-v2");
    await docker(["stop", "clawql-journey-console"]);
  })();

  let postUpstreams = [];
  let historyPreserved = false;
  try {
    await Promise.all([
      runSteps3To8({
        consoleUrl: haConsoleUrl,
        gatewayUrl: haGatewayUrl,
        ha: true,
        state: deployState,
        rememberSecret,
        results: deployResults,
        byId,
        onStep3Started: () => triggerDeploy(),
      }).finally(() => triggerDeploy()),
      deployTask,
    ]);

    postUpstreams = await probeUpstreams(`${haConsoleUrl}/`, { count: 4 });
    const afterSessions = await request(`${haConsoleUrl}/api/managed/agent-chat`, {
      jar: deployState.orgA.jar,
      origin: haConsoleUrl,
    });
    historyPreserved =
      afterSessions.status === 200 &&
      Boolean((afterSessions.json?.sessions ?? []).find((row) => row?.id === deployState.sessionA));
  } finally {
    // Always restore console (v1) and Caddy HA config cleanly.
    await docker(["start", "clawql-journey-console"]).catch(() => undefined);
    await reloadCaddyConfig("/etc/caddy/Caddyfile.ha").catch(() => undefined);
  }

  const verdict = rollingDeployVerified({
    preUpstreams,
    postUpstreams,
    oldUpstream: "console:3040",
    newUpstream: "console-v2:3040",
    steps3to8: deployResults.steps,
    historyPreserved,
  });
  if (!verdict.ok) {
    throw new Error(`rolling deploy verification failed: ${verdict.failures.join(" | ")}`);
  }
  return {
    preUpstreams: [...new Set(preUpstreams)],
    postUpstreams: [...new Set(postUpstreams)],
    historyPreserved,
  };
}

async function main() {
  assertHarnessOff(process.env);
  await loadLocalSupabaseEnv();
  const gitCommit = await builtImagesCommit(productImages);
  const catalog = stepsForStage(stage);
  const results = createResults(stage, { gitCommit });
  const resultsPath = process.env.CLAWQL_JOURNEY_RESULTS ?? defaultResultsPath(here, stage);
  await mkdir(dirname(resultsPath), { recursive: true });

  try {
    const bootEvidence = await bootChecks(defaultConsoleUrl, defaultGatewayUrl);
    recordStep(results, {
      id: "boot",
      title: "Production images are up with the harness off",
      status: "pass",
      evidence: bootEvidence,
    });
  } catch (err) {
    recordStep(results, {
      id: "boot",
      title: "Production images are up with the harness off",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
    markRemainingNotRun(results, catalog, "boot failed; later steps were not run");
    await finish(results, resultsPath);
    return;
  }

  if (bootOnly) {
    markRemainingNotRun(results, catalog, "boot-only run; journey steps were not executed");
    await finish(results, resultsPath, { bootOnly: true });
    return;
  }

  const byId = Object.fromEntries(STAGE1.map((s) => [s.id, s]));
  const state = createJourneyState();
  const secretsUsed = [];

  const { step1Passed } = await runSteps1To18({
    consoleUrl: defaultConsoleUrl,
    gatewayUrl: defaultGatewayUrl,
    ha: false,
    results,
    catalog,
    byId,
    state,
    secretsUsed,
  });

  if (!step1Passed) {
    await finish(results, resultsPath);
    return;
  }

  await runStep(results, byId["19"], async () => {
    const rememberSecret = makeSecretTracker(secretsUsed);
    // Re-authenticate Org B so adding a model key satisfies fresh-sign-in rules reliably.
    if (state.orgB?.email && state.orgB?.password) {
      state.orgB.jar = await loginWithPassword(
        defaultConsoleUrl,
        state.orgB.email,
        state.orgB.password
      );
    }
    const orgBModelKey = `sk-journey-b-${randomBytes(12).toString("hex")}`;
    rememberSecret(orgBModelKey);
    const addKeyRes = await jsonPost(
      `${defaultConsoleUrl}/api/managed/connections`,
      { action: "add_account", providerId: "openai", secret: orgBModelKey },
      { jar: state.orgB.jar, origin: defaultConsoleUrl }
    );
    if (addKeyRes.status !== 200) {
      throw new Error(
        `org B add model key failed ${addKeyRes.status}: ${addKeyRes.text.slice(0, 300)}`
      );
    }
    // Step 11 let org B's cloud provider read documents. Turn that off before the upload.
    const policy = await jsonPost(
      `${defaultConsoleUrl}/api/managed/data-policy`,
      { documents: "local_only", allowedProviders: [] },
      { jar: state.orgB.jar, origin: defaultConsoleUrl }
    );
    if (policy.status !== 200) {
      throw new Error(`org B data policy failed ${policy.status}: ${policy.text.slice(0, 200)}`);
    }
    const word = `localonly${randomBytes(6).toString("hex")}`;
    const pdf = buildTwoPagePdf({ page1: "local only page", page2: word });
    const upload = await uploadMemoryFile(
      defaultConsoleUrl,
      state.orgB.jar,
      pdf,
      "local-only.pdf",
      "application/pdf"
    );
    if (upload.status !== 200) {
      throw new Error(`org B PDF upload failed ${upload.status}: ${upload.text.slice(0, 200)}`);
    }
    // The fakes must receive these references, or a missing word would prove nothing.
    const chatAsked = promptWithReference(localOnlyPrompt());
    const codingAsked = promptWithReference(localOnlyPrompt());
    const chat = await jsonPost(
      `${defaultConsoleUrl}/api/managed/agent-chat`,
      {
        prompt: chatAsked.prompt,
        providerId: "openai",
        modelId: JOURNEY_MODEL_ID,
      },
      { jar: state.orgB.jar, origin: defaultConsoleUrl }
    );
    const settledChat =
      chat.status === 200
        ? await waitForTurnSettled(defaultConsoleUrl, state.orgB.jar, chat.json?.session?.id)
        : null;
    const chatVerdict = localOnlyChatAccepted({
      status: chat.status,
      settledSession: settledChat,
      responseText: chat.text,
      secretWord: word,
      expectText: [chatAsked.reference],
    });
    if (!chatVerdict.ok) {
      throw new Error(`org B cloud chat check failed: ${chatVerdict.failures.join(" | ")}`);
    }
    const chatFinished = Boolean(finishedAssistantReplyText(settledChat));

    const paired = await pairAndStartRunner({
      consoleUrl: defaultConsoleUrl,
      jar: state.orgB.jar,
      rememberSecret,
      label: "journey-runner-local-only",
    });
    const coding = await jsonPost(
      `${defaultConsoleUrl}/api/managed/agent-chat`,
      {
        prompt: codingAsked.prompt,
        providerId: "claude",
        modelId: await resolveCodingAgentModelId(defaultConsoleUrl, state.orgB.jar, "claude"),
        runnerId: paired.runnerId,
        ...(paired.projectId ? { projectId: paired.projectId } : {}),
      },
      { jar: state.orgB.jar, origin: defaultConsoleUrl }
    );
    if (coding.status !== 200) {
      throw new Error(
        `org B coding-agent turn failed ${coding.status}: ${coding.text.slice(0, 200)}`
      );
    }
    const codingDone = await requireFinishedReply(
      defaultConsoleUrl,
      state.orgB.jar,
      coding.json?.session?.id,
      { expectText: [codingAsked.reference] }
    );
    if (JSON.stringify(codingDone).includes(word)) {
      throw new Error("the coding-agent thread contains the local-only document word");
    }

    const markedKey = await issueKey(
      defaultConsoleUrl,
      state.orgB.jar,
      "journey-b-openai",
      rememberSecret,
      { aiProvider: "openai" }
    );
    const recall = await mcpRecall(defaultGatewayUrl, markedKey.token, "local only page");
    const recallText = JSON.stringify(recall.body ?? {});
    if (recall.status !== 200 || recallText.includes(word) || !/withheld/.test(recallText)) {
      throw new Error(
        `memory_recall did not withhold the document (${recall.status}): ${recallText.slice(0, 300)}`
      );
    }

    const logs = await readFakeLogs();
    if (logs.includes(word)) {
      throw new Error("a fake outside service received the local-only document word");
    }
    if (chatFinished && !logs.includes(chatAsked.reference)) {
      throw new Error("the fake model has no record of the cloud chat, so the search was empty");
    }
    if (!logs.includes(codingAsked.reference)) {
      throw new Error("the fake model has no record of the coding-agent turn");
    }
    return {
      modelKeyAdded: addKeyRes.status,
      cloudChat: chatFinished ? "finished without the document" : "refused as not allowed",
      codingAgentTurn: "finished",
      memoryRecall: "withheld",
      wordReachedOutsideServices: false,
    };
  });

  await runStep(results, byId["20"], () => runStep20HaReplay({ byId, catalog }));

  await runStep(results, byId["21"], () => runStep21RollingDeploy({ byId }));

  if (
    UNWRITTEN_STEPS.some((id) => results.steps.find((step) => step.id === id)?.status === "pass")
  ) {
    throw new Error("an unwritten step was recorded as pass");
  }

  if (stage >= 2) {
    markRemainingNotRun(
      results,
      catalog.filter((s) => Number(s.id) >= 22 && Number(s.id) <= 24),
      "Stage 2 product steps were not run on this image"
    );
  }
  if (stage >= 3) {
    markRemainingNotRun(
      results,
      catalog.filter((s) => Number(s.id) >= 25),
      "Stage 3 product steps were not run on this image"
    );
  }

  await finish(results, resultsPath);
}

async function finish(results, resultsPath, extra = {}) {
  // `boot.sh` also runs node:22-alpine once, outside compose, to set the volume owner.
  results.images = await journeyImages(["node:22-alpine"]);
  await writeResults(results, resultsPath);
  const summary = summarize(results);
  process.stdout.write(
    `${JSON.stringify({ summary, resultsPath, passed: stagePassed(results), ...extra }, null, 2)}\n`
  );
  if (extra.bootOnly) {
    const boot = results.steps.find((step) => step.id === "boot");
    process.exit(boot?.status === "pass" ? 0 : 1);
  }
  if (!stagePassed(results)) process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});

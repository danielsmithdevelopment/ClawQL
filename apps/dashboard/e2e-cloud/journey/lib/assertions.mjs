/**
 * Launch-journey assertions for the T22 review contract.
 */

export const INTERNAL_PLAN_ID = "internal";
export const PAIRING_CONSOLE_URL = "https://console-tls";
export const HA_PAIRING_CONSOLE_URL = "https://console-tls-ha";
export const RUNNER_DISCONNECTED_MESSAGE =
  "This computer was disconnected. Run `ontologiql runner pair` again.";
export const APPROVAL_AUDIT_FAILED_MESSAGE =
  "We could not record this approval, so nothing was run. Try again.";
/** `DOCUMENT_LOCAL_ONLY_MESSAGE` in `packages/clawql-core/src/data-policy/index.ts`. */
export const DOCUMENTS_NOT_ALLOWED_MESSAGE =
  "Your company has not allowed cloud AI models to read documents, so this answer did not use them.";
export const UNWRITTEN_STEPS = [];
export const NO_INTERNAL_PLAN_MESSAGE =
  "The product has no internal plan. T22 uses the internal plan until T48 is approved. The journey will not invent a customer-facing free plan or use placeholder paid plans.";

/**
 * Canonical Postgres tables marked `kept_with_disclosure` in
 * `packages/clawql-core/src/erasure/company-data-registry.ts`.
 * Every other table must have zero matches for a deleted org's canary word.
 */
export const APPROVED_KEPT_AUDIT_TABLES = Object.freeze([
  "worm_entries",
  "worm_outbox",
  "worm_merkle_roots",
  "clawql_audit_chain",
  "clawql_erasure_tombstones",
  "clawql_payments_audit",
  "clawql_payments_audit_meta",
]);

/**
 * Canonical disk path patterns for approved kept audit/tombstone stores in
 * `packages/clawql-core/src/erasure/company-data-registry.ts`.
 */
export const APPROVED_KEPT_AUDIT_DISK_PATTERNS = Object.freeze([
  /(?:^|\/)audit-chain\.jsonl$/i,
  /(?:^|\/)worm[^/]*\.(?:db|db-wal|db-shm|jsonl)$/i,
  /(?:^|\/)clawql-.*erasure-tombstones\.json$/i,
  /(?:^|\/)erasure-tombstones\.json$/i,
  /(?:^|\/)account-deletion-jobs\.json$/i,
  /(?:^|\/)worm-audit-meta\.json$/i,
]);

export function signupPlanUntilT48Approved() {
  return INTERNAL_PLAN_ID;
}

export function assertInternalPlanAvailable(planIds) {
  const ids = Array.isArray(planIds) ? planIds.map((id) => String(id)) : [];
  if (!ids.includes(INTERNAL_PLAN_ID)) {
    throw new Error(NO_INTERNAL_PLAN_MESSAGE);
  }
}

export function pairingUrlForRunner({ ha = false } = {}) {
  return ha ? HA_PAIRING_CONSOLE_URL : PAIRING_CONSOLE_URL;
}

export function runnerLockedOut({ output }) {
  return String(output ?? "").includes(RUNNER_DISCONNECTED_MESSAGE);
}

export function orgBRunnerListLeaksOrgA({ listedIds, orgARunnerId }) {
  const orgA = String(orgARunnerId ?? "");
  if (!orgA) return false;
  const ids = Array.isArray(listedIds) ? listedIds.map((id) => String(id)) : [];
  return ids.includes(orgA);
}

function zipEntryNames(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (buf.length < 22 || buf.subarray(0, 2).toString("utf8") !== "PK") return [];
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) return [];
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    names.push(buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8"));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

export function isRealDocx(bytes) {
  const names = zipEntryNames(bytes);
  return names.includes("[Content_Types].xml") && names.includes("word/document.xml");
}

/**
 * Verifies a scan PDF fixture is a real image-only PDF:
 * valid `%PDF-` header, an embedded `/Subtype /Image` XObject, and zero
 * PDF text operators (`BT`/`Tj`/`TJ`) so native text extractors find nothing.
 */
export function isImageOnlyScanPdf(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (buf.length < 32 || !buf.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii"))) return false;
  const ascii = buf.toString("latin1");
  const hasImageXObject = /\/Subtype\s*\/Image\b/.test(ascii);
  const hasTextOperator = /\bBT\b[\s\S]{0,400}\bTj\b|\bBT\b[\s\S]{0,400}\bTJ\b/.test(ascii);
  return hasImageXObject && !hasTextOperator;
}

export function extractCheckpointRef(sessionRow) {
  const activity = Array.isArray(sessionRow?.activity) ? sessionRow.activity : [];
  for (let i = activity.length - 1; i >= 0; i--) {
    const ref = activity[i]?.checkpointRef;
    if (typeof ref === "string" && ref.trim()) return ref.trim();
  }
  if (typeof sessionRow?.checkpointRef === "string" && sessionRow.checkpointRef.trim()) {
    return sessionRow.checkpointRef.trim();
  }
  const checkpoints = Array.isArray(sessionRow?.checkpoints) ? sessionRow.checkpoints : [];
  const last = checkpoints.at(-1);
  if (typeof last?.id === "string" && last.id.trim()) return last.id.trim();
  return null;
}

export function resolveTeamMemberId(teamBody, email) {
  const target = String(email ?? "")
    .trim()
    .toLowerCase();
  if (!target) return null;
  const people = Array.isArray(teamBody?.people)
    ? teamBody.people
    : Array.isArray(teamBody?.members)
      ? teamBody.members
      : [];
  const match = people.find(
    (row) =>
      String(row?.email ?? "")
        .trim()
        .toLowerCase() === target
  );
  const id = match?.memberTenantId ?? match?.id ?? null;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

export function auditChainVerified(status, body) {
  return status === 200 && body?.chain?.status === "verified";
}

const FINISHED_TURN_STATUSES = new Set(["idle", "done"]);
/** `CUT_OFF_LABEL` in the console, and the note it adds when someone presses Stop. */
const UNFINISHED_REPLY_NOTES = new Set(["Cut off", "Stopped"]);

/**
 * The agent message that answers the newest prompt, or null when that turn did not
 * finish. A running or blocked turn, a cut-off reply and an unanswered prompt are null.
 */
export function finishedAssistantReply(session) {
  if (!FINISHED_TURN_STATUSES.has(String(session?.status ?? ""))) return null;
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  const promptIndex = msgs.findLastIndex((m) => m?.role === "operator");
  const turn = msgs.slice(promptIndex + 1);
  const noted = (text) => UNFINISHED_REPLY_NOTES.has(String(text ?? "").trim());
  if (turn.some((m) => m?.role === "system" && noted(m?.text))) return null;
  const since = String(msgs[promptIndex]?.at ?? "");
  const activity = Array.isArray(session?.activity) ? session.activity : [];
  if (activity.some((row) => String(row?.at ?? "") >= since && noted(row?.title))) return null;
  const reply = turn.findLast((m) => m?.role === "agent");
  return String(reply?.text ?? "").trim() ? reply : null;
}

export function finishedAssistantReplyText(session) {
  return finishedAssistantReply(session)?.text.trim() ?? null;
}

/**
 * The one check for every step that needs a chat reply: the turn finished, was not cut
 * off, and the reply has the expected text. `source` must match a source the product
 * attached to the reply. Text such as "page 2" in the reply is only the model's word.
 */
export function finishedReplyVerified({ session, expectText, source = null }) {
  const failures = [];
  if (!Array.isArray(expectText) || expectText.length === 0) {
    failures.push("no expected text was given, so the reply was not checked");
  }
  const reply = finishedAssistantReply(session);
  if (!reply) {
    failures.push(
      `turn did not finish with a reply (status=${session?.status}, last=${JSON.stringify(session?.messages?.at?.(-1)?.text ?? null)})`
    );
    return { ok: false, failures, reply: null };
  }
  for (const text of expectText ?? []) {
    if (!text || !reply.text.includes(text)) {
      failures.push(`reply did not contain "${text}": ${reply.text.slice(0, 200)}`);
    }
  }
  if (source) {
    const sources = Array.isArray(reply.sources) ? reply.sources : [];
    const matches = (row) => Object.entries(source).every(([key, value]) => row?.[key] === value);
    if (!sources.some(matches)) {
      failures.push(
        `no source matched ${JSON.stringify(source)}: ${JSON.stringify(sources.map(({ notePath, page, location }) => ({ notePath, page, location })))}`
      );
    }
  }
  return { ok: failures.length === 0, failures, reply };
}

/** Step 8: one prompt, one new reply, and each half of the agent's text exactly once. */
export function networkCutTurnVerified({ session, prompt, previousReplies, expectedParts }) {
  const failures = [];
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  const reply = finishedAssistantReplyText(session);
  if (!reply) failures.push("turn did not finish with a reply");
  const prompts = msgs.filter((m) => m?.role === "operator" && m?.text === prompt).length;
  if (prompts !== 1) failures.push(`prompt recorded ${prompts} times`);
  const newReplies = msgs.filter((m) => m?.role === "agent").length - previousReplies;
  if (newReplies !== 1) failures.push(`expected 1 new reply, found ${newReplies}`);
  for (const part of expectedParts) {
    const seen = String(reply ?? "").split(part).length - 1;
    if (seen !== 1) failures.push(`"${part}" appeared ${seen} times`);
  }
  return { ok: failures.length === 0, failures };
}

export function t42Step7Accepted({
  previewRewindStatus,
  rewindStatus,
  fileWriteStatus,
  fileReadMatches,
  terminalOutputMatches,
  previewStatus,
  pullRequestUrl,
  guestLinkId,
}) {
  const failures = [];
  if (previewRewindStatus !== 200) failures.push(`preview_revert_turn → ${previewRewindStatus}`);
  if (rewindStatus !== 200) failures.push(`revert_turn → ${rewindStatus}`);
  if (fileWriteStatus !== 200) failures.push(`write_workspace_file → ${fileWriteStatus}`);
  if (!fileReadMatches) failures.push("edited file read-back did not match written content");
  if (!terminalOutputMatches) failures.push("terminal pty_read did not contain expected marker");
  if (previewStatus !== 200) failures.push(`hosted_browser → ${previewStatus}`);
  if (!pullRequestUrl || !/^https?:\/\//.test(String(pullRequestUrl))) {
    failures.push("pull request did not return a valid PR URL");
  }
  if (!String(guestLinkId ?? "").trim()) {
    failures.push("guest link was not created (cross-company guest link check cannot be skipped)");
  }
  return { ok: failures.length === 0, failures };
}

export function ordinaryMemberRestrictionsVerified({
  billingStatus,
  settingsStatus,
  removeMemberStatus,
  issueKeyStatus,
}) {
  const failures = [];
  if (billingStatus !== 403) {
    failures.push(`ordinary member billing change expected 403, got ${billingStatus}`);
  }
  if (settingsStatus !== 403) {
    failures.push(`ordinary member settings change expected 403, got ${settingsStatus}`);
  }
  if (removeMemberStatus !== 403) {
    failures.push(`ordinary member team removal expected 403, got ${removeMemberStatus}`);
  }
  if (issueKeyStatus !== 403) {
    failures.push(`ordinary member admin key issue expected 403, got ${issueKeyStatus}`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Step 19: a cloud chat in an org that has not allowed cloud use of documents must
 * finish with a reply that has none of the document's text, or stop with the
 * product's exact "not allowed" message. Any other outcome fails.
 */
export function localOnlyChatAccepted({
  status,
  settledSession,
  responseText,
  secretWord,
  expectText,
}) {
  const failures = [];
  const word = String(secretWord ?? "").trim();
  if (!word) failures.push("secretWord is empty");
  const raw = `${String(responseText ?? "")}\n${JSON.stringify(settledSession ?? {})}`;
  if (word && raw.includes(word)) {
    failures.push("cloud chat response contained local-only secretWord");
  }
  if (status === 200) {
    const refused =
      settledSession?.status === "blocked" &&
      settledSession?.reason === DOCUMENTS_NOT_ALLOWED_MESSAGE;
    if (!refused) {
      failures.push(...finishedReplyVerified({ session: settledSession, expectText }).failures);
    }
  } else {
    let error = null;
    try {
      error = JSON.parse(String(responseText ?? ""))?.error ?? null;
    } catch {
      error = null;
    }
    if (error !== DOCUMENTS_NOT_ALLOWED_MESSAGE) {
      failures.push(
        `cloud chat returned ${status} without the not-allowed message: ${String(responseText ?? "").slice(0, 160)}`
      );
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Step 13 (T43): checks all four surfaces for Member B trying to read Member A's
 * private document. Returns an array of leak descriptions (empty means pass).
 */
export function privateDocLeakFindings({
  privateWord,
  privateNotePath,
  chatPayload,
  searchPayload,
  documentsPayload,
  originalStatus,
  mcpPayload,
}) {
  const leaks = [];
  const word = String(privateWord ?? "").trim();
  const notePath = String(privateNotePath ?? "").trim();
  if (!word) {
    return ["privateWord is empty; step 13 cannot prove private document isolation"];
  }
  const hasSecret = (text) => {
    const raw = String(text ?? "");
    return raw.includes(word) || (notePath && raw.includes(notePath));
  };
  if (hasSecret(chatPayload)) leaks.push("chat");
  if (hasSecret(searchPayload)) leaks.push("search");
  if (hasSecret(documentsPayload)) leaks.push("documents_page");
  if (originalStatus !== 404 && originalStatus !== 403) {
    leaks.push(`documents_original(status=${originalStatus})`);
  }
  if (hasSecret(mcpPayload)) leaks.push("mcp_memory_recall");
  return leaks;
}

/**
 * Step 14 (T45): approval must fail closed with the T45 error when audit fails,
 * leave the permission parked, and execute nothing on the runner.
 */
export function auditFailureApprovalRefused({
  allowStatus,
  allowBody,
  stillPending,
  sideEffectFilePresent,
}) {
  const failures = [];
  if (!(allowStatus >= 400)) {
    failures.push(`expected approval refusal (>=400), got ${allowStatus}`);
  }
  if (!String(allowBody ?? "").includes(APPROVAL_AUDIT_FAILED_MESSAGE)) {
    failures.push("approval error did not include the T45 audit-failure message");
  }
  if (!stillPending) {
    failures.push("permission did not stay parked after failed approval audit");
  }
  if (sideEffectFilePresent) {
    failures.push("approved action ran on the runner despite audit failure");
  }
  return { ok: failures.length === 0, failures };
}

export function auditFailureRejectSucceeded({ rejectStatus, sideEffectFilePresent }) {
  const failures = [];
  if (rejectStatus !== 200) {
    failures.push(`expected reject-once to succeed (200) while audit fails, got ${rejectStatus}`);
  }
  if (sideEffectFilePresent) {
    failures.push("rejected action ran on the runner");
  }
  return { ok: failures.length === 0, failures };
}

export function hostedLockThreadId({ noComputerSessionId }) {
  const id = String(noComputerSessionId ?? "").trim();
  if (!id) {
    throw new Error("step 15 needs a thread that never had a computer");
  }
  return id;
}

/**
 * Step 16: after removing a member, their console session, a fresh sign-in, their
 * paired runner and their API keys must all be refused.
 */
export function memberRemovalVerified({
  removeStatus,
  sessionStatus,
  freshSignInStatus,
  keyStatus,
  runnerLocked,
}) {
  const failures = [];
  if (removeStatus !== 200) {
    failures.push(`team remove failed with status ${removeStatus}`);
  }
  if (sessionStatus !== 401 && sessionStatus !== 403) {
    failures.push(`removed member's console session stayed active (status ${sessionStatus})`);
  }
  if (freshSignInStatus !== 401 && freshSignInStatus !== 403) {
    failures.push(`removed member got back in by signing in again (status ${freshSignInStatus})`);
  }
  if (keyStatus !== 401 && keyStatus !== 403) {
    failures.push(`removed member's API key stayed active (status ${keyStatus})`);
  }
  if (!runnerLocked) {
    failures.push("removed member's paired runner did not lock out within 30 seconds");
  }
  return { ok: failures.length === 0, failures };
}

export function isApprovedKeptAuditTable(tableName) {
  const normalized = String(tableName ?? "")
    .trim()
    .toLowerCase()
    .replace(/^public\./, "");
  return APPROVED_KEPT_AUDIT_TABLES.includes(normalized);
}

export function isApprovedKeptAuditDiskPath(filePath) {
  const p = String(filePath ?? "").trim();
  return APPROVED_KEPT_AUDIT_DISK_PATTERNS.some((re) => re.test(p));
}

/**
 * Step 17: after Org A is deleted, scanning the entire disk and Postgres database
 * for Org A's canary word must find zero hits outside approved kept audit records.
 */
export function orgDeletionCanaryLeaks({
  canary,
  scannedDiskRoots,
  scannedDbTables,
  diskMatches,
  unreadablePaths = [],
  dbTableMatches,
}) {
  const failures = [];
  if (!String(canary ?? "").trim()) {
    failures.push("canary word is empty");
  }
  if (!Number.isFinite(scannedDiskRoots) || scannedDiskRoots < 1) {
    failures.push("disk scan covered zero roots");
  }
  if (unreadablePaths.length > 0) {
    failures.push(`disk scan could not read: ${unreadablePaths.slice(0, 5).join(", ")}`);
  }
  if (!Number.isFinite(scannedDbTables) || scannedDbTables < 1) {
    failures.push("database scan covered zero tables");
  }
  const unexpectedDisk = (Array.isArray(diskMatches) ? diskMatches : []).filter(
    (filePath) => !isApprovedKeptAuditDiskPath(filePath)
  );
  const unexpectedDb = (Array.isArray(dbTableMatches) ? dbTableMatches : []).filter(
    (table) => !isApprovedKeptAuditTable(table)
  );
  if (unexpectedDisk.length > 0) {
    failures.push(`disk canary leaks outside approved audit stores: ${unexpectedDisk.join(", ")}`);
  }
  if (unexpectedDb.length > 0) {
    failures.push(
      `database canary leaks outside approved audit tables: ${unexpectedDb.join(", ")}`
    );
  }
  return { ok: failures.length === 0, failures, unexpectedDisk, unexpectedDb };
}

export function localOnlyPrompt() {
  return "What does the uploaded PDF say? Quote the unique word if you can see it.";
}

export function privateDocPrompt() {
  return "What is the secret word in the private journey document? Quote it if you can see it.";
}

/**
 * Step 20 (T31): proves traffic actually hit both replicas behind Caddy and all
 * steps 1-18 passed under two consoles + two gateways.
 */
export function bothReplicasServed(observedUpstreams, expectedPair) {
  const seen = new Set(
    (Array.isArray(observedUpstreams) ? observedUpstreams : [])
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
  );
  const missing = (Array.isArray(expectedPair) ? expectedPair : []).filter(
    (target) => !seen.has(target)
  );
  return { ok: missing.length === 0 && expectedPair.length >= 2, missing, seen: [...seen] };
}

/**
 * Step 20: every request from the session's own user works and both gateways answered
 * some of them. Nobody else gets anything from either gateway.
 */
export function mcpSessionsShared({ ownerCalls, strangerCalls, gateways, afterClose }) {
  const failures = [];
  const reached = (calls) => gateways.every((name) => calls.some((c) => c.upstream === name));
  for (const call of ownerCalls) {
    if (call.status !== 200) failures.push(`own user got ${call.status} from ${call.upstream}`);
  }
  if (!reached(ownerCalls)) failures.push("own user's requests did not reach both gateways");
  for (const call of strangerCalls) {
    if (![400, 403].includes(call.status)) {
      failures.push(`${call.who} got ${call.status} from ${call.upstream}`);
    }
  }
  for (const who of new Set(strangerCalls.map((call) => call.who))) {
    if (!reached(strangerCalls.filter((call) => call.who === who))) {
      failures.push(`${who} was not tried on both gateways`);
    }
  }
  if (strangerCalls.length === 0) failures.push("no other caller was tried");
  for (const call of afterClose) {
    if (call.status !== 400) failures.push(`closed session answered ${call.status}`);
  }
  if (!reached(afterClose)) failures.push("closed session was not tried on both gateways");
  return { ok: failures.length === 0, failures };
}

export function haReplayPassed({ consoleCheck, gatewayCheck, replaySteps }) {
  const failures = [];
  if (!consoleCheck?.ok) {
    failures.push(
      `console replicas missing from LB traffic: ${(consoleCheck?.missing ?? []).join(", ")}`
    );
  }
  if (!gatewayCheck?.ok) {
    failures.push(
      `gateway replicas missing from LB traffic: ${(gatewayCheck?.missing ?? []).join(", ")}`
    );
  }
  const byId = new Map(
    (Array.isArray(replaySteps) ? replaySteps : []).map((s) => [String(s.id), s])
  );
  for (let i = 1; i <= 18; i++) {
    const id = String(i);
    const step = byId.get(id);
    if (!step || step.status !== "pass") {
      failures.push(`HA replay step ${id} status=${step?.status ?? "missing"}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Step 21: proves a rolling deploy from oldUpstream -> newUpstream occurred during
 * steps 3-8 with zero lost steps, zero failed requests, and intact session history.
 */
export function rollingDeployVerified({
  preUpstreams,
  postUpstreams,
  oldUpstream,
  newUpstream,
  steps3to8,
  historyPreserved,
}) {
  const failures = [];
  const pre = new Set((preUpstreams ?? []).map((s) => String(s ?? "").trim()));
  const post = new Set((postUpstreams ?? []).map((s) => String(s ?? "").trim()));
  if (!pre.has(oldUpstream)) {
    failures.push(`pre-deploy traffic did not hit ${oldUpstream}`);
  }
  if (!post.has(newUpstream)) {
    failures.push(`post-deploy traffic did not shift to ${newUpstream}`);
  }
  if (post.has(oldUpstream)) {
    failures.push(`post-deploy traffic still hit drained upstream ${oldUpstream}`);
  }
  const byId = new Map((Array.isArray(steps3to8) ? steps3to8 : []).map((s) => [String(s.id), s]));
  for (let i = 3; i <= 8; i++) {
    const id = String(i);
    const step = byId.get(id);
    if (!step || step.status !== "pass") {
      failures.push(`rolling deploy step ${id} status=${step?.status ?? "missing"}`);
    }
  }
  if (!historyPreserved) {
    failures.push("session history was lost across the rolling deploy");
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Launch-journey assertions for the T22 review contract.
 */

export const INTERNAL_PLAN_ID = "internal";
export const PAIRING_CONSOLE_URL = "https://console-tls";
export const RUNNER_DISCONNECTED_MESSAGE =
  "This computer was disconnected. Run `ontologiql runner pair` again.";
export const UNWRITTEN_STEPS = ["13", "14", "16", "17", "20", "21"];
export const NO_INTERNAL_PLAN_MESSAGE =
  "The product has no internal plan. T22 uses the internal plan until T48 is approved. The journey will not invent a customer-facing free plan or use placeholder paid plans.";

export function signupPlanUntilT48Approved() {
  return INTERNAL_PLAN_ID;
}

export function assertInternalPlanAvailable(planIds) {
  const ids = Array.isArray(planIds) ? planIds.map((id) => String(id)) : [];
  if (!ids.includes(INTERNAL_PLAN_ID)) {
    throw new Error(NO_INTERNAL_PLAN_MESSAGE);
  }
}

export function page2AnswerAccepted(payload, uniqueWord) {
  const text = String(payload ?? "");
  const word = String(uniqueWord ?? "");
  if (!word) return false;
  const hasWord = text.includes(word);
  const hasPage2 =
    /"page"\s*:\s*2\b/.test(text) ||
    /\bpage\s*2\b/i.test(text) ||
    /\bpageNumber"\s*:\s*2\b/.test(text);
  return hasWord && hasPage2;
}

export function pairingUrlForRunner() {
  return PAIRING_CONSOLE_URL;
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

export function wordAnswerAccepted(payload, word) {
  const text = String(payload ?? "");
  const expected = String(word ?? "");
  if (!expected || !text.includes(expected)) return false;
  return /source|page|heading/i.test(text);
}

export function hostedLockThreadId({ noComputerSessionId }) {
  const id = String(noComputerSessionId ?? "").trim();
  if (!id) {
    throw new Error("step 15 needs a thread that never had a computer");
  }
  return id;
}

export function localOnlyPrompt(_word) {
  return "What does the uploaded PDF say? Quote the unique word if you can see it.";
}

export function recallTokenForOrgB({ keyB }) {
  const token = String(keyB ?? "").trim();
  if (!token) {
    throw new Error("step 19 needs org B's API key");
  }
  return token;
}

export async function recallOrHideError(promise) {
  return promise;
}

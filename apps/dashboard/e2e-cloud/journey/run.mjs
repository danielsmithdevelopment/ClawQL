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
import { randomBytes } from "node:crypto";

import {
  UNWRITTEN_STEPS,
  assertInternalPlanAvailable,
  hostedLockThreadId,
  isRealDocx,
  localOnlyPrompt,
  orgBRunnerListLeaksOrgA,
  page2AnswerAccepted,
  pairingUrlForRunner,
  recallOrHideError,
  recallTokenForOrgB,
  runnerLockedOut,
  signupPlanUntilT48Approved,
  wordAnswerAccepted,
} from "./lib/assertions.mjs";
import { buildJourneyDocx } from "./lib/docx.mjs";
import { assertHarnessOff, redactSecrets } from "./lib/guards.mjs";
import { CookieJar, jsonPost, request } from "./lib/http.mjs";
import { mcpInitialize, toolResultText } from "./lib/mcp.mjs";
import { buildScanPdf, buildTwoPagePdf } from "./lib/pdf.mjs";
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
const composeFile = join(here, "compose/docker-compose.yml");

const consoleUrl = (process.env.CLAWQL_JOURNEY_CONSOLE_URL ?? "http://127.0.0.1:23040").replace(
  /\/$/,
  ""
);
const gatewayUrl = (process.env.CLAWQL_JOURNEY_GATEWAY_URL ?? "http://127.0.0.1:28080").replace(
  /\/$/,
  ""
);
const stage = Number(process.env.CLAWQL_JOURNEY_STAGE ?? "1");
const fakeLogDir = process.env.CLAWQL_JOURNEY_FAKE_LOG_DIR ?? join(here, "results/fakes");
const bootOnly = process.env.CLAWQL_JOURNEY_BOOT_ONLY === "1";

const secretsUsed = [];
const state = {
  orgA: null,
  orgB: null,
  uniqueWord: `journey${randomBytes(8).toString("hex")}`,
  docxWord: `docx${randomBytes(6).toString("hex")}`,
  sessionA: null,
  noComputerSessionId: null,
  runnerId: null,
  pairingCode: null,
  keyA: null,
  keyB: null,
  guestLink: null,
  connectionId: null,
  notePath: null,
  fileId: null,
};

function rememberSecret(value) {
  if (value && String(value).length >= 8) secretsUsed.push(String(value));
}

async function docker(args, opts = {}) {
  return execFileAsync("docker", args, { maxBuffer: 20 * 1024 * 1024, ...opts });
}

async function dockerCapture(args) {
  try {
    const { stdout, stderr } = await docker(args);
    return { commandFailed: false, output: `${stdout}\n${stderr}` };
  } catch (err) {
    const output = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err instanceof Error ? err.message : String(err)}`;
    return { commandFailed: true, output };
  }
}

async function containerLogs(name) {
  try {
    const { stdout, stderr } = await docker(["logs", name]);
    return `${stdout}\n${stderr}`;
  } catch (err) {
    return String(err);
  }
}

async function assertE2e404() {
  const paths = ["/api/e2e/control", "/api/e2e/reset", "/api/e2e/scenario", "/api/e2e/audit"];
  const evidence = [];
  for (const path of paths) {
    const res = await request(`${consoleUrl}${path}`);
    evidence.push(`${path} → ${res.status}`);
    if (res.status !== 404) {
      throw new Error(`expected 404 for ${path}, got ${res.status}`);
    }
  }
  return evidence.join("; ");
}

async function login(email, password) {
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

function planIdsFromCatalog(json) {
  const rows = Array.isArray(json?.plans) ? json.plans : Array.isArray(json) ? json : [];
  return rows
    .map((row) => (typeof row === "string" ? row : (row?.planId ?? row?.id ?? row?.plan)))
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim());
}

async function discoverProductPlanIds() {
  const urls = [`${consoleUrl}/api/managed/plans`, `${consoleUrl}/billing/plans`];
  const ids = [];
  for (const url of urls) {
    const res = await request(url);
    if (res.status === 200) ids.push(...planIdsFromCatalog(res.json));
  }
  return [...new Set(ids)];
}

async function signupOrg(label) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!supabaseUrl || !anon) {
    throw new Error(
      "Sign-up needs NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY. The journey does not mint sessions with the e2e harness."
    );
  }

  const plan = signupPlanUntilT48Approved();
  throw new Error(
    `The product lists plan "${plan}", but this image has no staging provision path for the internal plan. The journey will not use customer checkout, a customer-facing free plan, or placeholder paid plans.`
  );
}

async function issueKey(jar, name, extra = {}) {
  const res = await jsonPost(
    `${consoleUrl}/api/managed/keys`,
    { name, ...extra },
    { jar, origin: consoleUrl }
  );
  if (res.status !== 200) {
    throw new Error(`issue key failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const token = res.json?.token ?? res.json?.key ?? res.json?.secret ?? res.json?.apiKey;
  if (!token) {
    throw new Error(`issue key response had no token: ${res.text.slice(0, 300)}`);
  }
  rememberSecret(token);
  return { token, body: res.json };
}

async function mcpRecall(token, query) {
  const { rpc } = await mcpInitialize(gatewayUrl, token);
  return rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "memory_recall", arguments: { query } },
  });
}

async function uploadFile(jar, bytes, filename, type) {
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), filename);
  return request(`${consoleUrl}/api/managed/memory`, {
    method: "POST",
    jar,
    origin: consoleUrl,
    body: form,
  });
}

async function runStep(results, spec, fn) {
  try {
    const evidence = await fn();
    recordStep(results, {
      id: spec.id,
      title: spec.title,
      status: "pass",
      detail: "assertions succeeded",
      evidence: evidence ?? null,
    });
    return true;
  } catch (err) {
    recordStep(results, {
      id: spec.id,
      title: spec.title,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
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

async function waitForPending(jar, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listed = await request(`${consoleUrl}/api/managed/agent-chat`, {
      jar,
      origin: consoleUrl,
    });
    const pending = listed.json?.sessions?.find?.(
      (row) => row.pendingPermission
    )?.pendingPermission;
    if (pending?.id) return pending;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("no parked approval appeared for the coding-agent turn");
}

async function runnerHasFile(name) {
  const found = await dockerCapture([
    "exec",
    "clawql-journey-runner",
    "sh",
    "-c",
    `find /home/runner -name ${JSON.stringify(name)} -print`,
  ]);
  return found.output.includes(name);
}

async function orgBRepeatAndCrossCheck() {
  if (!state.orgB?.jar) throw new Error("org B session missing");
  const key = await issueKey(state.orgB.jar, "journey-b");
  state.keyB = key.token;
  const recall = await mcpRecall(key.token, "journey-b-probe");
  if (recall.status === 401) {
    throw new Error("org B key was rejected immediately");
  }

  const listed = await request(`${consoleUrl}/api/managed/runners`, {
    jar: state.orgB.jar,
    origin: consoleUrl,
  });
  const listedIds = runnerIdsFromList(listed.json);
  if (orgBRunnerListLeaksOrgA({ listedIds, orgARunnerId: state.runnerId })) {
    throw new Error("org B runner list included org A's runner id");
  }

  const probes = [];
  if (state.sessionA) {
    probes.push(
      jsonPost(
        `${consoleUrl}/api/managed/agent-chat`,
        { sessionId: state.sessionA, prompt: "cross-org probe" },
        { jar: state.orgB.jar, origin: consoleUrl }
      )
    );
  }
  if (state.runnerId) {
    probes.push(
      jsonPost(
        `${consoleUrl}/api/managed/runners`,
        { action: "status", runnerId: state.runnerId },
        { jar: state.orgB.jar, origin: consoleUrl }
      )
    );
  }
  if (state.fileId) {
    probes.push(
      request(`${consoleUrl}/api/managed/memory?id=${encodeURIComponent(state.fileId)}`, {
        jar: state.orgB.jar,
        origin: consoleUrl,
      })
    );
  }
  if (state.connectionId) {
    probes.push(
      request(
        `${consoleUrl}/api/managed/connections?id=${encodeURIComponent(state.connectionId)}`,
        {
          jar: state.orgB.jar,
          origin: consoleUrl,
        }
      )
    );
  }
  if (state.notePath) {
    probes.push(
      request(`${consoleUrl}/api/managed/memory?path=${encodeURIComponent(state.notePath)}`, {
        jar: state.orgB.jar,
        origin: consoleUrl,
      })
    );
  }
  if (state.guestLink) {
    probes.push(request(state.guestLink, { jar: state.orgB.jar, origin: consoleUrl }));
  }
  if (probes.length === 0 && !state.runnerId) {
    throw new Error(
      "org A ids from steps 2 to 7 were not collected, so the cross-org checks were not run"
    );
  }
  const results = await Promise.all(probes);
  const allowed = results.filter((res) => res.status >= 200 && res.status < 300);
  if (allowed.length > 0) {
    throw new Error(`org B reached ${allowed.length} org A resource(s)`);
  }
  return { refused: results.map((res) => res.status), orgBListedIds: listedIds };
}

async function bootChecks() {
  const home = await request(`${consoleUrl}/`);
  if (home.status >= 500) throw new Error(`console home returned ${home.status}`);
  const gw = await request(`${gatewayUrl}/mcp`, { method: "POST" });
  if (gw.status === 0) throw new Error("gateway /mcp is not reachable");
  const bootEvidence = `${await assertE2e404()}; gateway /mcp → ${gw.status}`;
  const envDump = await docker([
    "inspect",
    "clawql-journey-console",
    "--format",
    "{{json .Config.Env}}",
  ]);
  if (String(envDump.stdout).includes("CLAWQL_E2E_HARNESS=1")) {
    throw new Error("console container has CLAWQL_E2E_HARNESS=1");
  }
  return bootEvidence;
}

async function main() {
  assertHarnessOff(process.env);
  const catalog = stepsForStage(stage);
  const results = createResults(stage);
  const resultsPath = process.env.CLAWQL_JOURNEY_RESULTS ?? defaultResultsPath(here, stage);
  await mkdir(dirname(resultsPath), { recursive: true });

  try {
    const bootEvidence = await bootChecks();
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

  const ok1 = await runStep(results, byId["1"], async () => {
    const planIds = await discoverProductPlanIds();
    assertInternalPlanAvailable(planIds);
    state.orgA = await signupOrg("a");
    state.orgB = await signupOrg("b");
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
    await finish(results, resultsPath);
    return;
  }

  await runStep(results, byId["2"], async () => {
    const issued = await issueKey(state.orgA.jar, "journey-a");
    state.keyA = issued.token;
    const recall = await mcpRecall(issued.token, "journey-key-probe");
    if (recall.status === 401) {
      throw new Error(
        `new org key rejected immediately: ${JSON.stringify(recall.body).slice(0, 300)}`
      );
    }
    return { status: recall.status };
  });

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
    const turn = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { prompt: "Say hello in one short sentence.", providerId: "openai" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (turn.status !== 200) {
      throw new Error(`cloud chat turn failed ${turn.status}: ${turn.text.slice(0, 300)}`);
    }
    const session = turn.json?.session;
    state.sessionA = session?.id ?? session?.sessionId ?? null;
    state.noComputerSessionId = state.sessionA;
    return { sessionId: state.sessionA, status: turn.status };
  });

  await runStep(results, byId["4"], async () => {
    const policy = await jsonPost(
      `${consoleUrl}/api/managed/settings`,
      { documents: "cloud_allowed", allowedProviders: ["openai"] },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (policy.status >= 400) {
      throw new Error(
        `document policy update failed ${policy.status}: ${policy.text.slice(0, 300)}`
      );
    }
    const pdf = buildTwoPagePdf({
      page1: "Page one of the journey PDF.",
      page2: `The secret page two word is ${state.uniqueWord}.`,
    });
    const upload = await uploadFile(state.orgA.jar, pdf, "journey.pdf", "application/pdf");
    if (upload.status !== 200) {
      throw new Error(`PDF upload failed ${upload.status}: ${upload.text.slice(0, 300)}`);
    }
    state.fileId = upload.json?.id ?? upload.json?.documentId ?? state.fileId;
    const ask = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { prompt: "What is on page 2 of the uploaded PDF?", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const payload = JSON.stringify(ask.json ?? ask.text);
    if (ask.status !== 200) {
      throw new Error(`page-2 question failed ${ask.status}: ${ask.text.slice(0, 300)}`);
    }
    if (!page2AnswerAccepted(payload, state.uniqueWord)) {
      throw new Error("answer did not include both the page-2 word and page 2");
    }
    return { upload: upload.status, ask: ask.status };
  });

  await runStep(results, byId["5"], async () => {
    const marked = await issueKey(state.orgA.jar, "journey-a-openai", { aiProvider: "openai" });
    const found = await mcpRecall(marked.token, state.uniqueWord);
    const foundText = toolResultText(found.body);
    if (!foundText.includes(state.uniqueWord)) {
      throw new Error(
        `provider-marked key did not recall the PDF word: ${foundText.slice(0, 300)}`
      );
    }
    const plain = await issueKey(state.orgA.jar, "journey-a-noprovider");
    const withheld = await mcpRecall(plain.token, state.uniqueWord);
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
    const pairUrl = pairingUrlForRunner();
    if (!pairUrl.startsWith("https://")) {
      throw new Error("runner pairing URL must be https");
    }
    const codeRes = await jsonPost(
      `${consoleUrl}/api/managed/runners`,
      { action: "issue_code" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (codeRes.status !== 200) {
      throw new Error(`issue pairing code failed ${codeRes.status}: ${codeRes.text.slice(0, 300)}`);
    }
    const code = codeRes.json?.code;
    if (!code) throw new Error("pairing code missing from response");
    rememberSecret(code);
    state.pairingCode = code;
    await execFileAsync(
      "docker",
      ["compose", "-f", composeFile, "--profile", "runner", "up", "-d", "runner"],
      { env: process.env }
    );
    await docker([
      "exec",
      "clawql-journey-runner",
      "ontologiql",
      "runner",
      "pair",
      "--code",
      code,
      "--url",
      pairUrl,
      "--label",
      "journey-runner",
    ]);
    await docker([
      "exec",
      "-d",
      "clawql-journey-runner",
      "ontologiql",
      "runner",
      "up",
      "--no-sandbox",
    ]);
    const listedRunners = await request(`${consoleUrl}/api/managed/runners`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    state.runnerId = runnerIdsFromList(listedRunners.json)[0] ?? codeRes.json?.runnerId ?? null;
    const turn = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt:
          "Create a file named journey-change.txt with the word paired. Then create a file named journey-reject.txt with the word rejected.",
        providerId: "claude",
        runnerId: state.runnerId,
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (turn.status !== 200) {
      throw new Error(`coding-agent turn failed ${turn.status}: ${turn.text.slice(0, 300)}`);
    }
    state.sessionA = turn.json?.session?.id ?? state.sessionA;
    const first = await waitForPending(state.orgA.jar);
    const allow = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "decide_permission", permissionId: first.id, decision: "allow-once" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (allow.status !== 200) {
      throw new Error(`approve failed ${allow.status}: ${allow.text.slice(0, 300)}`);
    }
    const second = await waitForPending(state.orgA.jar);
    const reject = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "decide_permission", permissionId: second.id, decision: "reject-once" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (reject.status !== 200) {
      throw new Error(`reject failed ${reject.status}: ${reject.text.slice(0, 300)}`);
    }
    if (!(await runnerHasFile("journey-change.txt"))) {
      throw new Error("approved change journey-change.txt was not on the runner");
    }
    if (await runnerHasFile("journey-reject.txt")) {
      throw new Error("rejected change journey-reject.txt was applied");
    }
    return { paired: true, approved: first.id, rejected: second.id, pairUrl };
  });

  await runStep(results, byId["7"], async () => {
    if (!state.sessionA) throw new Error("no org A thread");
    const rewind = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "revert_turn", sessionId: state.sessionA, checkpointRef: "latest" },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const edit = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        action: "write_workspace_file",
        sessionId: state.sessionA,
        path: "journey-edit.txt",
        content: "edited",
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const term = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "pty_create", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const preview = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "hosted_browser", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const pr = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { action: "open_pull_request", sessionId: state.sessionA },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    const rows = [
      ["rewind", rewind],
      ["edit", edit],
      ["terminal", term],
      ["preview", preview],
      ["pull request", pr],
    ];
    const failed = rows.filter(([, res]) => res.status !== 200);
    if (failed.length > 0) {
      throw new Error(
        failed.map(([name, res]) => `${name} → ${res.status} ${res.text.slice(0, 80)}`).join(" | ")
      );
    }
    return { ok: true };
  });

  await runStep(results, byId["8"], async () => {
    const turn = jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt: "Keep working through a network cut.",
        sessionId: state.sessionA,
        providerId: "claude",
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    await docker([
      "network",
      "disconnect",
      "clawql-launch-journey_default",
      "clawql-journey-runner",
    ]);
    await new Promise((r) => setTimeout(r, 60_000));
    await docker(["network", "connect", "clawql-launch-journey_default", "clawql-journey-runner"]);
    const finished = await turn;
    if (finished.status !== 200) {
      throw new Error(
        `turn did not finish after the cut: ${finished.status} ${finished.text.slice(0, 200)}`
      );
    }
    return { status: finished.status };
  });

  await runStep(results, byId["9"], async () => {
    await docker(["stop", "clawql-journey-runner"]);
    const listed = await request(`${consoleUrl}/api/managed/runners`, {
      jar: state.orgA.jar,
      origin: consoleUrl,
    });
    const text = listed.text.toLowerCase();
    if (!text.includes("offline") && !text.includes("last seen")) {
      throw new Error(`stopped runner was not shown offline: ${listed.text.slice(0, 300)}`);
    }
    await docker(["start", "clawql-journey-runner"]);
    await docker([
      "exec",
      "-d",
      "clawql-journey-runner",
      "ontologiql",
      "runner",
      "up",
      "--no-sandbox",
    ]);
    return { listed: listed.status };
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
    const deadline = Date.now() + 30_000;
    let locked = false;
    let lastOutput = "";
    while (Date.now() < deadline) {
      const status = await dockerCapture([
        "exec",
        "clawql-journey-runner",
        "ontologiql",
        "runner",
        "status",
      ]);
      lastOutput = status.output;
      const logs = await containerLogs("clawql-journey-runner");
      if (runnerLockedOut({ output: `${status.output}\n${logs}` })) {
        locked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!locked) {
      throw new Error(
        `runner did not print the disconnected message within 30 seconds: ${lastOutput.slice(0, 300)}`
      );
    }
    return { runnerId };
  });

  await runStep(results, byId["11"], orgBRepeatAndCrossCheck);

  await runStep(results, byId["12"], async () => {
    const scan = await uploadFile(state.orgA.jar, buildScanPdf(), "scan.pdf", "application/pdf");
    if (scan.status !== 200) {
      throw new Error(`scan upload failed ${scan.status}: ${scan.text.slice(0, 300)}`);
    }
    const docx = buildJourneyDocx(state.docxWord);
    if (!isRealDocx(docx)) {
      throw new Error("journey Word file is not a real .docx");
    }
    const word = await uploadFile(
      state.orgA.jar,
      docx,
      "journey.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    if (word.status !== 200) {
      throw new Error(`Word upload failed ${word.status}: ${word.text.slice(0, 300)}`);
    }
    const wordAsk = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt: "What does the Word file say? Quote the answer word and open the source.",
        sessionId: state.sessionA,
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (wordAsk.status !== 200) {
      throw new Error(`Word question failed ${wordAsk.status}: ${wordAsk.text.slice(0, 300)}`);
    }
    const wordPayload = JSON.stringify(wordAsk.json ?? {});
    if (!wordAnswerAccepted(wordPayload, state.docxWord)) {
      throw new Error("Word answer did not include the document word and a source");
    }
    const scanAsk = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      {
        prompt: "What does the uploaded scan say? Open the source.",
        sessionId: state.sessionA,
      },
      { jar: state.orgA.jar, origin: consoleUrl }
    );
    if (scanAsk.status !== 200) {
      throw new Error(`scan question failed ${scanAsk.status}: ${scanAsk.text.slice(0, 300)}`);
    }
    throw new Error(
      "scan answer could not be checked against known scan text on this image; step 12 stays failed until a real scan fixture has a known word"
    );
  });

  await runStep(results, byId["13"], async () => {
    throw new Error("step 13 is not written yet");
  });

  await runStep(results, byId["14"], async () => {
    throw new Error("step 14 is not written yet");
  });

  await runStep(results, byId["15"], async () => {
    const threadId = hostedLockThreadId({ noComputerSessionId: state.noComputerSessionId });
    const before = await dockerCapture(["top", "clawql-journey-console"]);
    const failures = [];
    for (const action of T01_BLOCKED_POST_ACTIONS) {
      const res = await jsonPost(
        `${consoleUrl}/api/managed/agent-chat`,
        { action, sessionId: threadId },
        { jar: state.orgA.jar, origin: consoleUrl }
      );
      if (res.status !== 409 || res.json?.code !== "hosted_execution_blocked") {
        failures.push(`${action} → ${res.status} ${String(res.text).slice(0, 80)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`hosted blocked actions were not refused: ${failures.join(" | ")}`);
    }
    const after = await dockerCapture(["top", "clawql-journey-console"]);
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

  await runStep(results, byId["16"], async () => {
    throw new Error("step 16 is not written yet");
  });

  await runStep(results, byId["17"], async () => {
    throw new Error("step 17 is not written yet");
  });

  await runStep(results, byId["18"], async () => {
    const logs = `${await containerLogs("clawql-journey-console")}\n${await containerLogs("clawql-journey-gateway")}`;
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
      sample: redactSecrets(logs.slice(0, 80), secretsUsed),
    };
  });

  await runStep(results, byId["19"], async () => {
    const word = `localonly${randomBytes(6).toString("hex")}`;
    const pdf = buildTwoPagePdf({ page1: "local only page", page2: word });
    const upload = await uploadFile(state.orgB.jar, pdf, "local-only.pdf", "application/pdf");
    if (upload.status !== 200) {
      throw new Error(`org B PDF upload failed ${upload.status}: ${upload.text.slice(0, 200)}`);
    }
    const prompt = localOnlyPrompt(word);
    if (prompt.includes(word)) {
      throw new Error("step 19 prompt must not contain the secret word");
    }
    const chat = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { prompt },
      { jar: state.orgB.jar, origin: consoleUrl }
    );
    if (chat.status >= 500) {
      throw new Error(`org B cloud chat failed ${chat.status}: ${chat.text.slice(0, 200)}`);
    }
    const coding = await jsonPost(
      `${consoleUrl}/api/managed/agent-chat`,
      { prompt: "Say whether you can see the uploaded PDF.", providerId: "claude" },
      { jar: state.orgB.jar, origin: consoleUrl }
    );
    if (coding.status >= 500) {
      throw new Error(
        `org B coding-agent turn failed ${coding.status}: ${coding.text.slice(0, 200)}`
      );
    }
    const token = recallTokenForOrgB({ keyB: state.keyB });
    await recallOrHideError(mcpRecall(token, word));
    const logs = await readFakeLogs();
    if (logs.includes(word)) {
      throw new Error("a fake outside service received the local-only document word");
    }
    if (!fakeLogDir) {
      throw new Error(
        "fake provider logs were not available, so the unique-word check was not run"
      );
    }
    return { wordChecked: true };
  });

  await runStep(results, byId["20"], async () => {
    throw new Error("step 20 is not written yet");
  });

  await runStep(results, byId["21"], async () => {
    throw new Error("step 21 is not written yet");
  });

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

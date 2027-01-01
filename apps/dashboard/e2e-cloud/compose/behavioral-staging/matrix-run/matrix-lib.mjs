/**
 * Shared result store and tool runner for the on-demand behavioral matrix.
 *
 * Every row is written to disk when it is recorded, so a script that stops
 * early keeps the rows it already checked. A tool that is missing on the host,
 * or a section that throws, becomes a blocked row and a runner problem. It is
 * never a pass.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { evidenceDir, runtimeDir } from "./paths.mjs";
import { maskText } from "./mask-results.mjs";

export const STATUSES = ["pass", "fail", "blocked", "deferred"];
export const stagingEvidenceDir = join(evidenceDir, "_staging");
export const resultsPath = join(stagingEvidenceDir, "run-results.json");
export const recordedPath = join(stagingEvidenceDir, "recorded.jsonl");
export const problemsPath = join(stagingEvidenceDir, "problems.jsonl");

const script = basename(process.argv[1] || "unknown");
const recordedHere = [];

export function readResults() {
  if (!existsSync(resultsPath)) return [];
  return JSON.parse(readFileSync(resultsPath, "utf8")).results || [];
}

export function summarize(rows) {
  return Object.fromEntries(STATUSES.map((s) => [s, rows.filter((r) => r.status === s).length]));
}

export function writeResults(rows) {
  const results = [...rows].sort((a, b) =>
    a.id.localeCompare(b.id, undefined, { numeric: true })
  );
  mkdirSync(stagingEvidenceDir, { recursive: true });
  writeFileSync(
    resultsPath,
    `${JSON.stringify({ summary: summarize(results), total: results.length, updatedAt: new Date().toISOString(), results }, null, 2)}\n`
  );
}

/** Write one evidence file. An absent body is written as a note, not thrown on. */
export function evid(id, name, body) {
  const dir = join(evidenceDir, id.split("-")[0], id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  writeFileSync(path, text ?? "(no output was captured)\n");
  return path;
}

export function record(id, status, notes, evidence_paths = []) {
  const value = status === true ? "pass" : status === false ? "fail" : status;
  if (!STATUSES.includes(value)) throw new Error(`${id}: unknown status ${String(status)}`);
  const row = {
    id,
    status: value,
    notes: maskText(notes),
    evidence_paths,
    script,
    at: new Date().toISOString(),
  };
  const rows = new Map(readResults().map((r) => [r.id, r]));
  rows.set(id, row);
  writeResults(rows.values());
  recordedHere.push(id);
  appendFileSync(recordedPath, `${JSON.stringify({ script, id, status: value })}\n`);
  evid(id, "result.json", row);
  console.log(`${value.toUpperCase()} ${id} ${row.notes.slice(0, 400)}`);
}

export function passIf(id, condition, notes, evidence_paths) {
  record(id, Boolean(condition), notes, evidence_paths);
}

/** A row this script lists but does not check. It must never count as a pass. */
export function notChecked(id, notes) {
  record(id, "blocked", `Not checked: the script has no assertion for this row. Its note was: ${notes}`);
}

export function problem(kind, detail) {
  mkdirSync(stagingEvidenceDir, { recursive: true });
  appendFileSync(problemsPath, `${JSON.stringify({ script, kind, detail: maskText(detail) })}\n`);
  console.error(`PROBLEM ${kind}: ${maskText(detail)}`);
}

/**
 * Run a host tool. stdout and stderr are always strings. `ok` is false when the
 * tool is missing, timed out, or exited non-zero.
 */
export function tool(command, args = [], options = {}) {
  const res = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  const missing = res.error?.code === "ENOENT";
  const error = missing ? `${command} is not installed on this host` : res.error?.message || "";
  if (missing) problem("missing-tool", error);
  return {
    ok: !res.error && res.status === 0,
    missing,
    error,
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/** Score a row from tool output, or block it when a tool could not run. */
export function passIfTools(id, tools, condition, notes, evidence_paths) {
  const missing = tools.find((t) => t.missing);
  if (missing) record(id, "blocked", `Not checked: ${missing.error}.`, evidence_paths);
  else passIf(id, condition, notes, evidence_paths);
}

/**
 * The secret from a key-issue response, which is shown only once. A script that
 * needs a key stops here without one, so its rows cannot be scored on calls it
 * never made. `body.key` describes the key and is not the secret.
 */
export function issuedKeySecret(name, status, body) {
  const secret = body?.secret;
  if (status !== 200 || typeof secret !== "string" || !secret) {
    const reason = body?.error ?? "the response has no secret";
    throw new Error(`could not issue the API key "${name}": ${status} ${reason}`);
  }
  return secret;
}

/** Row ids that a piece of script source can score, read from its record calls. */
export function rowsInSource(source) {
  const calls =
    /\b(?:record|passIf|passIfTools|notChecked|setRow)\(\s*"([A-Z]+-\d+)"|\bconst id = "([A-Z]+-\d+)"/g;
  return [...new Set([...source.matchAll(calls)].map((m) => m[1] || m[2]))];
}

/**
 * Run one independent part of a script. If it throws, the rows it did not reach
 * are blocked and the rest of the script continues.
 */
export async function section(run) {
  const start = recordedHere.length;
  try {
    return await run();
  } catch (error) {
    const message = String(error?.message || error).split("\n")[0].slice(0, 300);
    const done = new Set(recordedHere.slice(start));
    const ids = rowsInSource(String(run)).filter((id) => !done.has(id));
    problem("section-stopped", `${ids.join(", ") || "no rows left"}: ${message}`);
    console.error(error);
    for (const id of ids) record(id, "blocked", `Not checked: the check stopped early (${message}).`);
    return undefined;
  }
}

/** Pid of the process listening on a local port, or 0. */
export function listenerPid(port) {
  const res = tool("ss", ["-ltnpH", `sport = :${port}`]);
  return Number(/pid=(\d+)/.exec(res.stdout)?.[1] || 0);
}

/** Names and values from a throwaway service process started by boot-matrix.sh. */
export function serviceEnv(pid) {
  if (!pid) return {};
  const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  return Object.fromEntries(
    raw
      .split("\0")
      .filter(Boolean)
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
  );
}

function pidFile(name) {
  return join(runtimeDir, `${name}.pid`);
}

export function serviceLog(name) {
  const path = join(runtimeDir, "logs", `${name}.log`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Stop a service that boot-matrix.sh started. */
export async function stopService(name) {
  const pid = Number(readFileSync(pidFile(name), "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`${name} has no usable pid file`);
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      process.kill(pid, 0);
    } catch {
      return pid;
    }
  }
  process.kill(pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 500));
  return pid;
}

/** Start a service again from its start script, detached, with the same log file. */
export function startService(name, startScript) {
  const log = openSync(join(runtimeDir, "logs", `${name}.log`), "a");
  const child = spawn("bash", [startScript], {
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
  });
  closeSync(log);
  child.unref();
  writeFileSync(pidFile(name), `${child.pid}\n`);
  return child.pid;
}

/**
 * Stripe sends a subscription event next to checkout.session.completed, and a
 * hosted org is read-only until its subscription status is known. Scripts that
 * post a checkout event by hand post this one after it.
 */
export async function activateSubscription(customer, plan, id = `sub_${customer}`) {
  const created = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    id: `evt_sub_${customer}_${Date.now()}`,
    object: "event",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id,
        object: "subscription",
        customer,
        status: "active",
        cancel_at_period_end: false,
        current_period_end: created + 30 * 24 * 3600,
        items: { data: [{ price: { id: `price_${plan}` } }] },
      },
    },
  });
  const signature = createHmac("sha256", "whsec_throwaway")
    .update(`${created}.${payload}`)
    .digest("hex");
  const res = await fetch("http://127.0.0.1:18086/events/inbound/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${created},v1=${signature}`,
    },
    body: payload,
  });
  if (!res.ok) throw new Error(`subscription event refused: ${res.status} ${await res.text()}`);
}

/** Same user and signature as a real sign-in, with a sign-in time that is too old. */
export function staleToken(token) {
  const [header, payload] = token.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  claims.auth_time -= 7200;
  claims.iat -= 7200;
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", "staging-jwt-secret-throwaway").update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

#!/usr/bin/env node
/**
 * Run every matrix script in order. One script stopping does not stop the next.
 * Rows a stopped script never reached are blocked, so an older result for the
 * same row cannot stand in for the check that did not run.
 */
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  problemsPath,
  readResults,
  recordedPath,
  resultsPath,
  rowsInSource,
  stagingEvidenceDir,
  writeResults,
} from "./matrix-lib.mjs";
import { maskText } from "./mask-results.mjs";
import { evidenceDir } from "./paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Order matches the December 16, 2026 run. */
export const SCRIPTS = [
  "run-matrix.mjs",
  "continue-matrix.mjs",
  "expand-runnable.mjs",
  "fourth-pass.mjs",
  "remainder-matrix.mjs",
  "remainder2.mjs",
  "remainder3.mjs",
  "remainder4.mjs",
  "remainder5.mjs",
  "remainder6.mjs",
  "ops09-load.mjs",
  "passkey-probe.mjs",
  "witnesses/deletion/run.mjs",
  "witnesses/deletion/witness.mjs",
  "witnesses/deletion/followup.mjs",
  "witnesses/deletion/del08-invite.mjs",
  "witnesses/recovery/witness-live.mjs",
  "witnesses/pk09-pk10-probe.mjs",
  "witnesses/pk09-pk10-followup.mjs",
  "witnesses/pk10-screenshot.mjs",
  "witnesses/vlt08/witness.mjs",
  "witnesses/policy-ifc-witness.mjs",
  "witnesses/policy-ifc-witness2.mjs",
  "witnesses/rewitness-four-live.mjs",
  "witnesses/rewitness-four-followup.mjs",
  "witnesses/deferred/witness-live.mjs",
  "witnesses/deferred/witness-followup.mjs",
  "witnesses/deferred/witness-vlt20.mjs",
];

const SCRIPT_TIMEOUT_MS = Number(process.env.CLAWQL_MATRIX_SCRIPT_TIMEOUT_MS || 25 * 60_000);

/** Rows the script lists but did not record before it stopped. */
export function unreachedRows(source, script, recordedLines) {
  const reached = new Set(
    recordedLines
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.script === script)
      .map((entry) => entry.id)
  );
  return rowsInSource(source).filter((id) => !reached.has(id));
}

function runOne(path, logPath) {
  return new Promise((resolve) => {
    const log = createWriteStream(logPath);
    let tail = "";
    let timedOut = false;
    const child = spawn(process.execPath, [path], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, SCRIPT_TIMEOUT_MS);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        const masked = maskText(chunk);
        log.write(masked);
        process.stdout.write(masked);
        tail = (tail + masked).slice(-6000);
      });
    }
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      log.end();
      resolve({ code, signal, timedOut, tail });
    });
  });
}

function stopReason(run) {
  if (run.timedOut) return `timed out after ${Math.round(SCRIPT_TIMEOUT_MS / 60_000)} minutes`;
  const error = run.tail
    .split("\n")
    .reverse()
    .find((line) => /^\s*(?:\w*Error\b|[\w.]+: .*Error|Error:)/.test(line));
  return `exit ${run.code ?? run.signal}${error ? `: ${error.trim().slice(0, 240)}` : ""}`;
}

async function main() {
  const only = process.argv.slice(2);
  const list = only.length ? SCRIPTS.filter((s) => only.includes(s)) : SCRIPTS;
  const logs = join(stagingEvidenceDir, "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(evidenceDir, "witness-reports"), { recursive: true });
  if (!only.length) for (const p of [resultsPath, recordedPath, problemsPath]) rmSync(p, { force: true });

  const statuses = [];
  for (const script of list) {
    console.log(`== ${script} ==`);
    const path = join(here, script);
    const linesBefore = existsSync(recordedPath)
      ? readFileSync(recordedPath, "utf8").split("\n").filter(Boolean).length
      : 0;
    const started = Date.now();
    const run = await runOne(path, join(logs, `${script.replace(/\W+/g, "_")}.log`));
    const seconds = Math.round((Date.now() - started) / 1000);
    const ok = run.code === 0;
    const status = { script, ok, seconds };
    if (!ok) {
      status.reason = stopReason(run);
      const lines = existsSync(recordedPath)
        ? readFileSync(recordedPath, "utf8").split("\n").filter(Boolean).slice(linesBefore)
        : [];
      status.unreached = unreachedRows(readFileSync(path, "utf8"), basename(script), lines);
      const rows = new Map(readResults().map((r) => [r.id, r]));
      for (const id of status.unreached) {
        rows.set(id, {
          id,
          status: "blocked",
          notes: `Not checked: ${script} stopped before this row (${status.reason}).`,
          evidence_paths: [],
          script: basename(script),
          at: new Date().toISOString(),
        });
      }
      writeResults(rows.values());
      appendFileSync(
        problemsPath,
        `${JSON.stringify({ script, kind: "script-stopped", detail: status.reason })}\n`
      );
      console.error(`STOPPED ${script}: ${status.reason}`);
    }
    statuses.push(status);
    console.log(`== ${relative(here, path)} ${ok ? "finished" : "STOPPED"} in ${seconds}s ==`);
  }
  writeFileSync(
    join(stagingEvidenceDir, "script-status.json"),
    `${JSON.stringify(statuses, null, 2)}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

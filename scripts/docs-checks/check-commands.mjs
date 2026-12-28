#!/usr/bin/env node
/**
 * Command tester. Copies commands from the published pages and runs them in throwaway
 * containers with no network and no credentials, one container for each page.
 *
 *   node scripts/docs-checks/check-commands.mjs                  build the image and run
 *   node scripts/docs-checks/check-commands.mjs --list           show each decision, run nothing
 *   node scripts/docs-checks/check-commands.mjs --page /helm/    only pages whose name has this
 *   node scripts/docs-checks/check-commands.mjs --report out.md  also write the full report
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { decide, DEPENDS } from "./command-rules.mjs";
import { compareWithKnown, loadKnownIssues } from "./known-issues.mjs";
import { readPublishedCommands } from "./page-commands.mjs";
import { rootFrom } from "./sites.mjs";
import { staticProblem } from "./static-check.mjs";

const IMAGE = "clawql-docs-commands";
const CHECKOUT = "/work/ClawQL";
const PAGE_TIMEOUT_MS = 10 * 60_000;

const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/** Decides every statement, and follows `cd` so file names are looked up in the right folder. */
export function planPage({ page, blocks }, root) {
  const steps = [];
  for (const block of blocks) {
    // A block that enters the checkout starts beside it. Any other block starts inside it.
    const entersCheckout = block.some((text) => /^cd ClawQL\b/.test(text));
    let cwd = "";
    let skipped = false;
    block.forEach((text, index) => {
      let step = { page, text, subject: oneLine(text), ...decide(page, text) };
      const cd = /^cd ([^\s;&|]+)$/.exec(text)?.[1];
      const folder = cd && !/[$<~]|^\//.test(cd) ? cd.replace(/^ClawQL(?:\/|$)/, "") : null;
      if (skipped && folder && !existsSync(join(root, cwd ?? "", folder))) {
        step = { ...step, mode: "not-run", rule: "depends", reason: DEPENDS };
        cwd = null;
      } else if (folder !== null && cwd !== null) {
        cwd = normalize(join(cwd, folder));
      }
      if (index === 0) step.dir = entersCheckout ? "/work" : CHECKOUT;
      // Commands that do run are judged by running them.
      if (step.mode === "not-run" && step.rule !== "depends" && cwd !== null)
        step.static = staticProblem(text, { root, cwd });
      if (step.mode === "not-run") skipped = true;
      steps.push(step);
    });
  }
  return steps;
}

function runInContainer(steps) {
  return new Promise((resolve) => {
    const name = `docs-check-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const child = spawn("docker", [
      ...["run", "--rm", "--interactive", "--init", "--name", name],
      ...["--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
      ...["--memory", "6g", "--pids-limit", "1024", IMAGE],
    ]);
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    const timer = setTimeout(() => spawnSync("docker", ["kill", name]), PAGE_TIMEOUT_MS);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(readResults(steps, output, errors));
    });
    child.stdin.end(JSON.stringify(steps));
  });
}

/** A step passes only when the container reported a clean result for it. */
export function readResults(steps, output, errors = "") {
  const events = [...output.matchAll(/^@@STEP (.*)$/gm)].map((m) => JSON.parse(m[1]));
  const started = new Set(events.filter((e) => e.started).map((e) => e.i));
  return steps.map((step, i) => {
    const event = events.find((e) => e.i === i && e.code !== undefined);
    if (!event) {
      const problem = started.has(i)
        ? "it did not finish"
        : `it was not reached, because an earlier command ended the session${errors ? `: ${errors.slice(-300)}` : ""}`;
      return { ...step, problem };
    }
    const http = [...event.output.matchAll(/^@@HTTP (\d+)$/gm)].map((m) => Number(m[1]));
    const badHttp = http.find((status) => status === 0 || status >= 400);
    let problem = null;
    if (badHttp !== undefined) {
      problem =
        badHttp === 0 ? "the address did not answer" : `the address answered HTTP ${badHttp}`;
    } else if (event.code !== 0) {
      problem = `it ended with exit code ${event.code}`;
    } else if (step.expect && !step.expect.test(event.output)) {
      problem = "it stopped before it finished";
    } else if (
      step.mode === "run" &&
      !/ --help$/.test(step.text) &&
      /^Usage: /.test(event.output.trimStart())
    ) {
      problem = "it printed its usage help instead of doing anything";
    }
    return { ...step, problem, output: event.output.replace(/^@@HTTP .*\n?/gm, "").trim() };
  });
}

async function inParallel(items, limit, work) {
  const queue = [...items.entries()];
  const results = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift())
      results[next[0]] = await work(next[1]);
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** Turns decided and executed steps into findings for the known-issues comparison. */
export function findingsOf(steps) {
  const findings = [];
  for (const step of steps) {
    if (step.mode === "undecided") {
      findings.push({
        page: step.page,
        subject: step.subject,
        problem: "no rule decides whether to run it. Add one to command-rules.mjs.",
      });
    } else if (step.problem || step.static) {
      findings.push({
        page: step.page,
        subject: step.subject,
        problem: step.problem || step.static,
        detail: step.problem ? step.output?.slice(-600) : undefined,
      });
    }
  }
  return findings;
}

export function reportOf(steps) {
  const count = (test) => steps.filter(test).length;
  const ran = (s) => s.mode !== "not-run" && s.mode !== "undecided" && s.mode !== "setup";
  const lines = [
    "# Commands on public pages",
    "",
    `- Ran and worked: ${count((s) => ran(s) && !s.problem)}`,
    `- Ran and failed: ${count((s) => ran(s) && s.problem)}`,
    `- Settings and folder changes applied for later commands: ${count((s) => s.mode === "setup")}`,
    `- **Not run: ${count((s) => s.mode === "not-run")}.** These are not tested and do not count as working.`,
    "",
    "## Not run",
    "",
  ];
  const reasons = Map.groupBy(
    steps.filter((s) => s.mode === "not-run"),
    (s) => s.reason
  );
  for (const [reason, group] of [...reasons].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`### ${reason} (${group.length})`, "");
    for (const s of group) lines.push(`- \`${s.page}\`: \`${s.subject.replaceAll("`", "'")}\``);
    lines.push("");
  }
  lines.push("## Ran", "");
  for (const s of steps.filter(ran)) {
    lines.push(
      `- ${s.problem ? `FAILED (${s.problem})` : "worked"} \`${s.page}\`: \`${s.subject.replaceAll("`", "'")}\``
    );
  }
  return `${lines.join("\n")}\n`;
}

function buildImage(root) {
  if (!existsSync(join(root, "dist/onboarding/cli.js"))) {
    throw new Error("The checkout is not built. Run `npm ci` and `npm run build` first.");
  }
  const result = spawnSync(
    "docker",
    [
      "build",
      "--quiet",
      "--tag",
      IMAGE,
      "--file",
      join(root, "scripts/docs-checks/sandbox.Dockerfile"),
      root,
    ],
    { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, DOCKER_BUILDKIT: "1" } }
  );
  if (result.status !== 0) throw new Error("could not build the test image");
}

async function main() {
  const root = rootFrom(process.argv);
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const only = option("--page");
  const plans = readPublishedCommands(root)
    .filter(({ page }) => !only || page.includes(only))
    .map((page) => planPage(page, root));

  if (args.includes("--list")) {
    for (const s of plans.flat()) {
      console.log(
        `${s.mode}${s.rule ? `(${s.rule})` : ""}\t${s.page}\t${s.subject}${s.static ? `\t! ${s.static}` : ""}`
      );
    }
    return;
  }

  if (!args.includes("--no-build")) buildImage(root);
  const done = await inParallel(plans, 3, async (steps) => {
    const live = steps.filter((s) => s.mode !== "not-run" && s.mode !== "undecided");
    // Only settings: there is nothing to test, so do not start a container.
    if (live.every((s) => s.mode === "setup")) return steps;
    // A step that starts in a new folder must keep that even when an earlier one is skipped.
    let dir;
    const runnable = [];
    for (const step of steps) {
      dir = step.dir ?? dir;
      if (!live.includes(step)) continue;
      runnable.push({ ...step, dir });
      dir = undefined;
    }
    const results = await runInContainer(runnable);
    let next = 0;
    return steps.map((step) => (live.includes(step) ? results[next++] : step));
  });

  const steps = done.flat();
  const report = reportOf(steps);
  if (option("--report")) writeFileSync(option("--report"), report);
  if (args.includes("--json")) writeFileSync(option("--json"), JSON.stringify(steps, null, 2));
  console.log(report.split("\n## ")[0]);

  const known = loadKnownIssues(root).commands.filter(
    (entry) => !only || entry.pages?.some((page) => page.includes(only))
  );
  const { errors, stillKnown } = compareWithKnown(findingsOf(steps), known);
  if (errors.length) {
    console.error(`commands: ${errors.length} problem(s)\n`);
    for (const error of errors) console.error(`  ${error}\n`);
    process.exit(1);
  }
  console.log(`commands: no new problems, ${stillKnown} known.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

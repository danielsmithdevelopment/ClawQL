import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** @typedef {"pass" | "fail" | "not_run"} StepStatus */

export function createResults(stage, meta = {}) {
  return {
    stage,
    ...(meta.gitCommit ? { gitCommit: meta.gitCommit } : {}),
    ...(meta.images ? { images: meta.images } : {}),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: [],
  };
}

export function recordStep(results, step) {
  results.steps.push({
    id: step.id,
    title: step.title,
    status: step.status,
    durationMs: typeof step.durationMs === "number" ? step.durationMs : null,
    detail: step.detail ?? "",
    evidence: step.evidence ?? null,
  });
}

export function markRemainingNotRun(results, ids, reason) {
  const seen = new Set(results.steps.map((s) => s.id));
  for (const item of ids) {
    if (seen.has(item.id)) continue;
    recordStep(results, {
      id: item.id,
      title: item.title,
      status: "not_run",
      detail: reason,
    });
  }
}

export function summarize(results) {
  const counts = { pass: 0, fail: 0, not_run: 0 };
  for (const step of results.steps) {
    counts[step.status] = (counts[step.status] ?? 0) + 1;
  }
  return counts;
}

export function stagePassed(results) {
  return results.steps.length > 0 && results.steps.every((step) => step.status === "pass");
}

export async function writeResults(results, filePath) {
  results.finishedAt = new Date().toISOString();
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(results, null, 2)}\n`, "utf8");
}

export function defaultResultsPath(root, stage) {
  return join(root, "results", `stage-${stage}.json`);
}

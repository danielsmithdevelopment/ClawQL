/**
 * Runs the two-process missed-audit flush outside the Vitest worker.
 * Vitest starts this script through close-inherited-fds.sh so flush children
 * cannot inherit the suite runner's descriptors.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dashboardRoot = join(here, "..", "..", "..", "..");
const wrapper = join(here, "close-inherited-fds.sh");
const worker = join(here, "agent-chat-approval-audit-flush-worker.ts");

/**
 * Bundle the worker as ESM so package imports use the `import` condition.
 * `tsx` loads those packages through `require`, which selects a CJS build whose
 * `createRequire(import.meta.url)` receives undefined.
 */
async function bundleFlushWorker() {
  const require = createRequire(join(dashboardRoot, "package.json"));
  const esbuild = require.resolve("esbuild/bin/esbuild");
  const outfile = join(
    dashboardRoot,
    "node_modules",
    ".cache",
    `t45-flush-worker-${process.pid}.mjs`
  );
  await mkdir(dirname(outfile), { recursive: true });
  const built = spawnSync(
    esbuild,
    [
      worker,
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--packages=external",
      `--alias:@=${join(dashboardRoot, "src")}`,
      `--outfile=${outfile}`,
    ],
    { cwd: dashboardRoot, encoding: "utf8" }
  );
  if (built.status !== 0) {
    throw new Error(built.stderr?.trim() || built.stdout?.trim() || "flush worker bundle failed");
  }
  return outfile;
}

function required(name) {
  const value = process.env[name]?.trim() ?? "";
  if (!value) {
    throw new Error(`${name} required`);
  }
  return value;
}

function spawnFlush(env, orgId, readyPath, goPath, workerBundle) {
  const child = spawn("bash", [wrapper, process.execPath, workerBundle], {
    cwd: dashboardRoot,
    env: {
      ...env,
      NODE_OPTIONS: "",
      CLAWQL_FLUSH_ORG_ID: orgId,
      CLAWQL_FLUSH_READY: readyPath,
      CLAWQL_FLUSH_GO: goPath,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stderr = [];
  let spawnError = null;
  child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  const done = new Promise((resolve, reject) => {
    child.on("error", (cause) => {
      spawnError = cause instanceof Error ? cause : new Error(String(cause));
      reject(spawnError);
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else
        reject(new Error(Buffer.concat(stderr).toString("utf8") || `flush worker exited ${code}`));
    });
  });
  void done.catch(() => undefined);
  return {
    child,
    done,
    stderrText: () => Buffer.concat(stderr).toString("utf8"),
    spawnErrorText: () => spawnError?.message ?? "",
  };
}

async function waitForReady(workers, readyPaths, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const workerProc of workers) {
      if (workerProc.spawnErrorText()) throw new Error(workerProc.spawnErrorText());
      if (workerProc.child.exitCode !== null) {
        throw new Error(
          workerProc.stderrText().trim() ||
            `flush worker exited ${workerProc.child.exitCode} before signaling ready`
        );
      }
    }
    let ready = true;
    for (const path of readyPaths) {
      try {
        const pid = (await readFile(path, "utf8")).trim();
        if (!/^\d+$/.test(pid)) {
          ready = false;
          break;
        }
      } catch {
        ready = false;
        break;
      }
    }
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const details = workers
    .map((workerProc) => workerProc.stderrText().trim())
    .filter(Boolean)
    .join("\n");
  throw new Error(
    details
      ? `flush workers did not signal ready:\n${details}`
      : "flush workers did not signal ready"
  );
}

async function main() {
  const home = required("CLAWQL_HOME");
  const orgId = required("CLAWQL_FLUSH_ORG_ID");
  const holdPath = required("CLAWQL_AGENT_CHAT_FLUSH_HOLD");
  const readyA = join(home, "flush-ready-a");
  const readyB = join(home, "flush-ready-b");
  const goPath = join(home, "flush-go");
  const flushLockPath = join(home, "orgs", orgId, "Dashboard", "audit-missed.json.flush.lock");
  await writeFile(holdPath, "hold\n", "utf8");
  const workerBundle = await bundleFlushWorker();
  const first = spawnFlush(process.env, orgId, readyA, goPath, workerBundle);
  const second = spawnFlush(process.env, orgId, readyB, goPath, workerBundle);
  try {
    await waitForReady([first, second], [readyA, readyB], 45_000);
    await writeFile(goPath, "go\n", "utf8");
    const deadline = Date.now() + 45_000;
    let overlapped = false;
    while (Date.now() < deadline) {
      for (const workerProc of [first, second]) {
        if (workerProc.child.exitCode !== null) {
          throw new Error(
            workerProc.stderrText().trim() ||
              `flush worker exited ${workerProc.child.exitCode} before the hold`
          );
        }
      }
      const held = (await readdir(home)).filter((name) => /^flush-hold\.\d+$/.test(name));
      if (held.length >= 2 || (held.length >= 1 && existsSync(flushLockPath))) {
        overlapped = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!overlapped) throw new Error("flush workers did not reach the overlap hold");
    await rm(holdPath, { force: true });
    await Promise.all([first.done, second.done]);
  } finally {
    await rm(holdPath, { force: true });
    if (first.child.exitCode === null) first.child.kill();
    if (second.child.exitCode === null) second.child.kill();
    await rm(workerBundle, { force: true });
  }
}

main().then(
  () => process.exit(0),
  (cause) => {
    console.error(cause instanceof Error ? cause.message : String(cause));
    process.exit(1);
  }
);

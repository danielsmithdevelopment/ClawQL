/**
 * Run several real processes that append to one audit log, with or without
 * random SIGKILLs, and report what each process was told about every entry.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

function startWorker(script, env, label, count, seen) {
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    env: {
      ...process.env,
      ...env,
      AUDIT_WORKER_LABEL: label,
      AUDIT_WORKER_COUNT: String(count),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => undefined);
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const worker = { child, saved: 0, stderr: () => stderr };
  worker.ready = new Promise((resolve, reject) => {
    child.once("close", (code) => reject(new Error(`${label} exited ${code}: ${stderr}`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line === "ready") return resolve();
      const [kind, id, ...rest] = line.split(" ");
      if (kind === "ok") {
        worker.saved += 1;
        seen.saved.push(id);
      } else if (kind === "fail") {
        seen.failed.push({ id, reason: rest.join(" ") });
      }
    });
  });
  worker.ready.catch(() => undefined);
  worker.closed = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal }))
  );
  return worker;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start `workers` processes together and let each append `perWorker` entries.
 * @returns {Promise<{ saved: string[], failed: { id: string, reason: string }[] }>}
 */
export async function appendFromManyProcesses({ script, env, workers, perWorker }) {
  const seen = { saved: [], failed: [] };
  const running = Array.from({ length: workers }, (_, i) =>
    startWorker(script, env, `w${i}`, perWorker, seen)
  );
  await Promise.all(running.map((w) => w.ready));
  for (const w of running) w.child.stdin.write("go\n");
  for (const w of running) {
    const { code, signal } = await w.closed;
    if (code !== 0) throw new Error(`worker ended with ${code ?? signal}: ${w.stderr()}`);
  }
  return seen;
}

/**
 * Keep `workers` processes appending and SIGKILL a random one `kills` times,
 * at a random moment, each time replacing it with a new process.
 */
export async function appendWithRandomKills({ script, env, workers, kills }) {
  const seen = { saved: [], failed: [] };
  let next = 0;
  const start = () => startWorker(script, env, `k${next++}`, 1_000_000, seen);
  const running = Array.from({ length: workers }, start);
  await Promise.all(running.map((w) => w.ready));
  for (const w of running) w.child.stdin.write("go\n");
  // Warm replacements, so the time between kills is not spent on process start.
  let spare = start();
  for (let i = 0; i < kills; i += 1) {
    await spare.ready;
    await sleep(Math.random() * 60);
    const at = Math.floor(Math.random() * running.length);
    const victim = running[at];
    victim.child.kill("SIGKILL");
    await victim.closed;
    spare.child.stdin.write("go\n");
    running[at] = spare;
    spare = start();
  }
  await sleep(100);
  spare.child.kill("SIGKILL");
  for (const w of running) w.child.stdin.write("stop\n");
  await Promise.all([...running, spare].map((w) => w.closed));
  return seen;
}

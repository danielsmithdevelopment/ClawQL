/**
 * Work to do when this process is asked to stop.
 *
 * Packages register here instead of listening for SIGTERM themselves. The HTTP gateway
 * runs the phases in order, after running requests have finished, and then exits. A
 * package that closed its database on the signal would take it away from those requests.
 *
 * - `begin`: stop starting new work (timers, workers). Runs at the signal.
 * - `flush`: save what waits in memory. Runs when no request is running any more.
 * - `close`: close databases and connections. Runs when every flush has ended.
 */

import { Effect } from "effect";

export type ProcessStopPhase = "begin" | "flush" | "close";

const PHASES: readonly ProcessStopPhase[] = ["begin", "flush", "close"];

type StopTask = {
  readonly phase: ProcessStopPhase;
  readonly name: string;
  readonly run: () => unknown;
};

type StopRegistry = {
  readonly tasks: Set<StopTask>;
  readonly background: Set<Promise<unknown>>;
  /** A host runs the phases, so signals are its business. */
  hostRuns: boolean;
  listening: boolean;
};

/** The Kubernetes default. */
const DEFAULT_GRACE_SECONDS = 30;
/** The process has exited this long before it would be killed. */
const EXIT_BEFORE_KILL_MS = 5_000;
/** Kept free for saving and closing when requests use all their time. */
const SAVE_AND_CLOSE_MS = 8_000;
export type ProcessStopLimits = {
  /** How long running requests may take to finish. */
  readonly requestsMs: number;
  /** The process exits after this, whatever still runs. */
  readonly totalMs: number;
};

/**
 * How long a server may take to stop. `CLAWQL_SHUTDOWN_GRACE_SECONDS` is the time until the
 * process is killed. The chart sets it to the pod's `terminationGracePeriodSeconds`.
 */
export function processStopLimits(env: NodeJS.ProcessEnv = process.env): ProcessStopLimits {
  const parsed = Number(env.CLAWQL_SHUTDOWN_GRACE_SECONDS?.trim() || DEFAULT_GRACE_SECONDS);
  const graceMs = (Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GRACE_SECONDS) * 1_000;
  const totalMs = Math.max(graceMs - EXIT_BEFORE_KILL_MS, graceMs / 2);
  return { totalMs, requestsMs: Math.max(totalMs - SAVE_AND_CLOSE_MS, totalMs * 0.6) };
}

/** On `globalThis`: the ESM and CJS builds of this package can both be loaded in one process. */
const registryKey = Symbol.for("clawql.process-stop");

function registry(): StopRegistry {
  const holder = globalThis as { [registryKey]?: StopRegistry };
  holder[registryKey] ??= {
    tasks: new Set(),
    background: new Set(),
    hostRuns: false,
    listening: false,
  };
  return holder[registryKey];
}

/**
 * Run `run` in `phase` when the process stops. `flush` tasks must resolve only when
 * nothing waits any more, and should save the most important entries first, because the
 * time is limited. Returns a function that removes the task.
 */
export function onProcessStop(
  phase: ProcessStopPhase,
  name: string,
  run: () => unknown
): () => void {
  const task: StopTask = { phase, name, run };
  registry().tasks.add(task);
  return () => {
    registry().tasks.delete(task);
  };
}

/**
 * Like {@link onProcessStop}, and in a process without a host that runs the phases, a
 * signal runs them. Such a process does not exit by itself after the signal.
 */
export function onProcessStopOrSignal(
  phase: ProcessStopPhase,
  name: string,
  run: () => unknown
): () => void {
  const remove = onProcessStop(phase, name, run);
  const state = registry();
  if (!state.listening) {
    state.listening = true;
    let started = false;
    const onSignal = (): void => {
      if (state.hostRuns || started) return;
      started = true;
      void Effect.runPromise(
        Effect.forEach(PHASES, (each) => runProcessStopPhaseEffect(each, 10_000), { discard: true })
      );
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  return remove;
}

/** The flush phase waits for `work`, which nobody else waits for. Returns `work`. */
export function finishBeforeProcessStop<T>(work: Promise<T>): Promise<T> {
  const { background } = registry();
  const settled: Promise<unknown> = work
    .catch(() => undefined)
    .finally(() => background.delete(settled));
  background.add(settled);
  return work;
}

async function finishBackgroundWork(): Promise<void> {
  const { background } = registry();
  while (background.size > 0) await Promise.all(background);
}

/** The calling host now runs the phases itself. */
export function takeOverProcessStop(): void {
  registry().hostRuns = true;
}

/**
 * Run every task of one phase at the same time and wait up to `limitMs`. A task that
 * fails or takes too long is printed and does not hold up the others. Returns the names
 * of those tasks.
 */
export function runProcessStopPhaseEffect(
  phase: ProcessStopPhase,
  limitMs: number
): Effect.Effect<readonly string[]> {
  return Effect.gen(function* () {
    const tasks = [...registry().tasks].filter((task) => task.phase === phase);
    if (phase === "flush") {
      tasks.push({ phase, name: "running tool calls and events", run: finishBackgroundWork });
    }
    const incomplete = yield* Effect.forEach(
      tasks,
      (task) =>
        Effect.tryPromise(async () => {
          await task.run();
        }).pipe(
          Effect.as(null as string | null),
          Effect.catch((error) =>
            Effect.sync(() => {
              const cause =
                error.cause instanceof Error ? error.cause.message : String(error.cause);
              console.error(`[clawql-stop] ${phase} failed: ${task.name}: ${cause}`);
              return task.name;
            })
          ),
          Effect.timeoutOption(limitMs),
          Effect.map((result) => {
            if (result._tag === "Some") return result.value;
            console.error(`[clawql-stop] ${phase} did not finish in time: ${task.name}`);
            return task.name;
          })
        ),
      { concurrency: "unbounded" }
    );
    return incomplete.filter((name) => name !== null);
  });
}

/** @internal test helper */
export function resetProcessStopForTests(): void {
  const state = registry();
  state.tasks.clear();
  state.background.clear();
  state.hostRuns = false;
}

/**
 * Finish credit transfers that stopped in state "started".
 * Safe to run twice: a done transfer is left unchanged.
 */
import { Effect } from "effect";
import { isCreditsEnabled } from "./config.js";
import { finishStartedCreditTransfers, type FinishStartedTransfersResult } from "./ledger.js";

const DEFAULT_INTERVAL_MS = 60_000;

export function startCreditsTransferRecoveryJob(input?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly intervalMs?: number;
  readonly run?: (env: NodeJS.ProcessEnv) => Promise<FinishStartedTransfersResult>;
}): () => void {
  const env = input?.env ?? process.env;
  if (!Effect.runSync(isCreditsEnabled(env))) {
    return () => undefined;
  }
  const intervalMs = input?.intervalMs ?? DEFAULT_INTERVAL_MS;
  const run = input?.run ?? ((jobEnv) => finishStartedCreditTransfers(jobEnv));
  const tick = () => {
    void run(env).catch((cause) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      console.error(`[payments] credit transfer recovery job failed: ${message}`);
    });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

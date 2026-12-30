/**
 * The console's part of the WORM trail: payments, approvals and erased notes.
 *
 * The console and the gateway use the same WORM store, with the same start rules. Each append
 * takes the store's lock, so both can write to it at once.
 */
import { bootHostWormEffect, isWormRequired } from "clawql-api";
import { Effect } from "effect";

import { isHostedMultiTenant } from "@/lib/managed/hosted-mode";

/** `clawql-memory/okf` loads the vault code, so only a console with a running trail does that. */
async function copyMemoryEventsToWorm(): Promise<void> {
  const [{ registerMemoryWormSink }, { createMemoryWormSink }] = await Promise.all([
    import("clawql-memory/okf"),
    import("clawql-audit"),
  ]);
  registerMemoryWormSink(createMemoryWormSink());
}

/**
 * Start the trail before anything can write to it. A hosted console, and any console that
 * requires entries, must not run without it and stops, as the gateway does. Next would keep the
 * process alive and answer every request with an error. Elsewhere the console still starts, and
 * every entry that is not saved is counted and printed.
 */
export async function startConsoleWorm(
  env: NodeJS.ProcessEnv = process.env,
  stop: () => void = () => process.exit(1)
): Promise<void> {
  try {
    if (await Effect.runPromise(bootHostWormEffect(env))) await copyMemoryEventsToWorm();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (isHostedMultiTenant(env) || isWormRequired(env)) {
      console.error(
        `[dashboard] The WORM audit trail did not start: ${reason}. Refusing to start.`
      );
      stop();
      return;
    }
    console.error(`[dashboard] The WORM audit trail did not start: ${reason}`);
  }
}

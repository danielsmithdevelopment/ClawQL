import { configureVaultSyncHooks } from "clawql-memory/sync/vault-sync-hooks";
import { onProcessStopOrSignal } from "clawql-core";
import {
  flushPendingAutoPush,
  maybeAutoPullBeforeRecall,
  runAutoPullOnStartup,
  scheduleAutoPushAfterIngest,
} from "../home-sync/auto.js";

let wired = false;
let shutdownHooksRegistered = false;

/** Wire debounced team bucket sync to memory ingest/recall (idempotent). */
export function configureHomeSyncHooks(): void {
  if (wired) return;
  wired = true;
  configureVaultSyncHooks({
    afterIngest: scheduleAutoPushAfterIngest,
    beforeRecall: maybeAutoPullBeforeRecall,
  });
  void runAutoPullOnStartup();
  registerHomeSyncShutdownHooks();
}

function registerHomeSyncShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  onProcessStopOrSignal("flush", "team vault sync", flushPendingAutoPush);
  process.once("beforeExit", () => {
    void flushPendingAutoPush().catch(() => undefined);
  });
}

export function resetHomeSyncHooksForTests(): void {
  wired = false;
  configureVaultSyncHooks({ afterIngest: null, beforeRecall: null });
}

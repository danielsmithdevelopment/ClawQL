import { Effect } from "effect";
import { runAppendWorker } from "../../../scripts/testing/audit-append/worker.mjs";
import { AuthWormService, authWormLayerFromEnv } from "../src/audit/auth-worm.js";

const layer = authWormLayerFromEnv();

await runAppendWorker((id) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const worm = yield* AuthWormService;
      return yield* worm.append({
        type: "MCP_TOKEN_VALIDATION_FAILED",
        reason: id,
        timestamp: new Date().toISOString(),
      });
    }).pipe(Effect.provide(layer))
  )
);

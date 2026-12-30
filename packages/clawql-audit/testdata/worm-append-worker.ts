/** Starts the WORM trail from the environment, saves `COUNT` entries, prints one line and stays up. */
import { Effect } from "effect";
import { appendProcessWormEffect, bootProcessWormFromEnvEffect } from "../src/process-worm.js";

await Effect.runPromise(bootProcessWormFromEnvEffect());
for (let i = 0; i < Number(process.env.COUNT); i += 1) {
  await Effect.runPromise(
    appendProcessWormEffect({
      type: "TOOL_CALL_ATTEMPT",
      timestamp: new Date().toISOString(),
      sessionId: "s",
      metadata: { toolName: `t${i}` },
    })
  );
}
console.log("saved");
setInterval(() => undefined, 1_000);

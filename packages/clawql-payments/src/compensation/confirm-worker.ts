/**
 * One process that confirms an agent action. The tests start several on one store.
 * It waits for a line on stdin, so that all of them confirm at the same moment.
 */
import { once } from "node:events";
import { resetStatePostgresPoolForTests } from "clawql-core";
import { Effect } from "effect";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { AgentCompensationService } from "./agent-compensation-service.js";

process.stdout.write("ready\n");
await once(process.stdin, "data");
process.stdin.destroy();
const result = await runPaymentsEffect(
  Effect.gen(function* () {
    const service = yield* AgentCompensationService;
    return yield* service.confirm({
      actionId: process.env.CLAWQL_CONFIRM_ACTION ?? "",
      code: process.env.CLAWQL_CONFIRM_CODE ?? "",
    });
  })
);
process.stdout.write(`${"payout" in result ? result.payout.id : result.balance.creditsUsd}\n`);
// An idle Postgres pool would keep this process alive for ten more seconds.
await resetStatePostgresPoolForTests();
process.exit(0);

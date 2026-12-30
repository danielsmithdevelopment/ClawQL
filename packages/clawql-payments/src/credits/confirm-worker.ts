/**
 * One process that confirms a staged transfer. The tests start several on one store.
 * It waits for a line on stdin, so that all of them confirm at the same moment.
 */
import { once } from "node:events";
import { AuditLive, resetStatePostgresPoolForTests } from "clawql-core";
import { Effect, Layer } from "effect";
import { lokiPushLiveLayer } from "../audit/loki.js";
import { PendingActionsService, pendingActionsLiveLayer } from "../compensation/pending-actions.js";
import { paymentAuditLiveLayer } from "../plugin/payment-audit-service.js";
import { CreditsService, creditsLiveLayer } from "./credits-service.js";
import { creditsDirectoryLiveLayer } from "./directory.js";
import { creditsLedgerLiveLayer } from "./ledger.js";
import { creditsRequestsLiveLayer } from "./requests.js";
import { creditsStepUpLiveLayer } from "./step-up.js";

const env = process.env;

/** The money has moved and the action still says "pending" when this process dies. */
const dieInsteadOfSaving = Layer.effect(
  PendingActionsService,
  Effect.map(PendingActionsService, (service) =>
    PendingActionsService.of({
      ...service,
      save: () => Effect.sync(() => process.kill(process.pid, "SIGKILL")),
    })
  )
).pipe(Layer.provide(pendingActionsLiveLayer(env)));

const credits = creditsLiveLayer(env).pipe(
  Layer.provide(
    Layer.mergeAll(
      paymentAuditLiveLayer(env).pipe(
        Layer.provide(Layer.mergeAll(AuditLive, lokiPushLiveLayer(env)))
      ),
      creditsLedgerLiveLayer(env),
      creditsStepUpLiveLayer(env),
      creditsRequestsLiveLayer(env).pipe(Layer.provide(creditsDirectoryLiveLayer(env))),
      env.CLAWQL_CONFIRM_DIE === "1" ? dieInsteadOfSaving : pendingActionsLiveLayer(env)
    )
  )
);

process.stdout.write("ready\n");
await once(process.stdin, "data");
process.stdin.destroy();
const { transferId } = await Effect.runPromise(
  Effect.gen(function* () {
    const service = yield* CreditsService;
    return yield* service.confirmTransfer({
      actionId: env.CLAWQL_CONFIRM_ACTION ?? "",
      code: env.CLAWQL_CONFIRM_CODE ?? "",
    });
  }).pipe(Effect.provide(credits))
);
process.stdout.write(`${transferId}\n`);
// An idle Postgres pool would keep this process alive for ten more seconds.
await resetStatePostgresPoolForTests();

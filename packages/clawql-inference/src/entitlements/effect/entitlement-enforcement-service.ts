import { Context, Effect, Layer } from "effect";
import type { PaymentsServices } from "clawql-payments/plugin";
import type { InferenceRequest, InferenceResponse } from "../../gateway.js";
import { InferenceGatewayService } from "../../fallback/effect/inference-gateway-service.js";
import {
  claimInferenceCallEffect,
  resolveInferenceTenantIdEffect,
} from "./entitlement-programs.js";

/** Effect service for plan entitlement + sync credit hold around gateway completion. */
export class EntitlementEnforcementService extends Context.Service<
  EntitlementEnforcementService,
  {
    readonly completeWithEnforcement: (
      request: InferenceRequest
    ) => Effect.Effect<InferenceResponse, unknown>;
  }
>()("clawql/EntitlementEnforcementService") {}

export function entitlementEnforcementLiveLayer(
  env: NodeJS.ProcessEnv
): Layer.Layer<EntitlementEnforcementService, never, InferenceGatewayService | PaymentsServices> {
  return Layer.effect(
    EntitlementEnforcementService,
    Effect.gen(function* () {
      const gateway = yield* InferenceGatewayService;
      const payments = yield* Effect.context<PaymentsServices>();

      const completeWithEnforcement = (request: InferenceRequest) =>
        Effect.gen(function* () {
          const tenantId = yield* resolveInferenceTenantIdEffect(request);
          const claim = yield* claimInferenceCallEffect({
            tenantId,
            model: request.model,
            correlationId: request.correlationId,
            env,
          });
          const response = yield* gateway
            .complete(request)
            .pipe(Effect.tapError(() => claim.giveBack));
          yield* claim.settle;
          return response;
        }).pipe(Effect.provide(payments));

      return EntitlementEnforcementService.of({ completeWithEnforcement });
    })
  );
}

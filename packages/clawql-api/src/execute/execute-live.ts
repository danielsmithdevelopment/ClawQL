import { Effect, Layer } from "effect";
import {
  closeFailedToolCall,
  closeToolCall,
  operationCall,
  recordToolCallAllowed,
} from "../audit/tool-call-audit.js";
import { ExecuteService } from "../execute-service.js";
import { loadSpec } from "../spec/spec-loader.js";
import type { LoadSpecFn } from "../search/search-core.js";
import { executeClawqlOperationEffect } from "./execute-core.js";

const saved = (write: () => Promise<void>): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: write,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Build an ExecuteService layer; optional `loadSpecFn` for tests and MCP overrides. */
export function makeExecuteLive(loadSpecFn: LoadSpecFn = loadSpec): Layer.Layer<ExecuteService> {
  return Layer.succeed(
    ExecuteService,
    ExecuteService.of({
      execute: (input) =>
        Effect.gen(function* () {
          const { call, own } = operationCall(input);
          const content = yield* executeClawqlOperationEffect(
            {
              operationId: input.operationId,
              args: input.args ?? {},
              fields: input.fields,
              where: input.where,
              approvedExecutionId: input.approvedExecutionId,
              sessionId: input.sessionId,
              tenantId: input.tenantId,
              requester: input.requester,
              // Regulated / CLAWQL_WORM_REQUIRED: rejects when the entry cannot be saved.
              beforeRun: () => recordToolCallAllowed(call),
              requestContext: input.requestContext,
            },
            loadSpecFn
          ).pipe(
            Effect.tapError((error) =>
              own ? saved(() => closeFailedToolCall(call, error)) : Effect.void
            )
          );
          if (own) yield* saved(() => closeToolCall(call, { content }));
          return { content };
        }),
    })
  );
}

export type { LoadSpecFn };

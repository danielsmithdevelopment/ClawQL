import { getMcpRequestContext, tenantScopedSessionId } from "clawql-core";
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
      execute: (input) => {
        // Read before the first step: after a wait, another request's context can be current. A host
        // that passes its own context wins, and `{}` means the host saw none.
        const seen = input.requestContext ?? getMcpRequestContext();
        const requestContext = seen ?? {};
        const tenantId = input.tenantId ?? seen?.tenantId?.trim();
        const sessionId = input.sessionId ?? tenantScopedSessionId(seen);
        return Effect.gen(function* () {
          const { call, own } = operationCall(input);
          const content = yield* executeClawqlOperationEffect(
            {
              operationId: input.operationId,
              args: input.args ?? {},
              fields: input.fields,
              where: input.where,
              approvedExecutionId: input.approvedExecutionId,
              sessionId,
              tenantId,
              requester: input.requester,
              // Regulated / CLAWQL_WORM_REQUIRED: rejects when the entry cannot be saved.
              beforeRun: () => recordToolCallAllowed(call),
              requestContext: input.requestContext,
            },
            loadSpecFn
          ).pipe(
            Effect.tapError(() => (own ? saved(() => closeFailedToolCall(call)) : Effect.void))
          );
          if (own) yield* saved(() => closeToolCall(call, { content }));
          return { content };
        });
      },
    })
  );
}

export type { LoadSpecFn };

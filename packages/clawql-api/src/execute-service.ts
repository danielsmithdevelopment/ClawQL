import type { McpRequestContext } from "clawql-core";
import { Context, Effect, Layer } from "effect";
import type { PendingRequester } from "./pending/pending-execution-types.js";
import type { ExecuteInputDecoded } from "./schema/search-execute-schema.js";

/** MCP `execute` pipeline input (from {@link ExecuteInputSchema}) plus host-only fields. */
export type ExecuteInput = ExecuteInputDecoded & {
  /**
   * Consume this approved parked mandate once (program proposal submit). Hosts set it;
   * it is never decoded from MCP `execute` arguments.
   */
  readonly approvedExecutionId?: string;
  /**
   * MCP / API session id for session IFC. Hosts inject from request context;
   * never decoded from agent-supplied MCP `execute` arguments (C18).
   */
  readonly sessionId?: string;
  /**
   * Managed org / tenant from verified claims. Hosts inject; never from MCP args.
   */
  readonly tenantId?: string;
  /** Who asks, from the verified session. Hosts inject; never from MCP args. */
  readonly requester?: PendingRequester;
  /** The verified context of the MCP request. Hosts inject; never from MCP args. */
  readonly requestContext?: McpRequestContext;
};

export type ExecuteOutput = {
  readonly content: { readonly type: "text"; readonly text: string }[];
};

export class ExecuteService extends Context.Service<
  ExecuteService,
  {
    readonly execute: (input: ExecuteInput) => Effect.Effect<ExecuteOutput, Error>;
  }
>()("clawql/ExecuteService") {}

export const executeNotConfigured = ExecuteService.of({
  execute: () =>
    Effect.fail(
      new Error("ExecuteService not configured — provide ExecuteLive in createClawQLApi")
    ),
});

export const ExecuteNotConfiguredLive = Layer.succeed(ExecuteService, executeNotConfigured);

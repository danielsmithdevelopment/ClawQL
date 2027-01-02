import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The test console puts the request abort signal here. A control wait started
 * by that request stops when the test closes the connection, so close() can
 * wait for the handler before it puts CLAWQL_HOME back.
 */
export const testRequestSignal = new AsyncLocalStorage<AbortSignal>();

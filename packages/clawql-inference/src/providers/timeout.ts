/** Longest wait for one provider answer. The OpenAI client uses the same default. */
const DEFAULT_PROVIDER_TIMEOUT_MS = 10 * 60_000;

export class ProviderTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The model provider did not answer within ${timeoutMs / 1000} seconds (timeout).`);
    this.name = "ProviderTimeoutError";
  }
}

export function providerTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.CLAWQL_INFERENCE_PROVIDER_TIMEOUT_MS?.trim());
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PROVIDER_TIMEOUT_MS;
}

/** Run a provider call that is cancelled, with a clear error, when the wait is too long. */
export async function withProviderTimeout<T>(
  env: NodeJS.ProcessEnv,
  call: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeoutMs = providerTimeoutMs(env);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await call(signal);
  } catch (cause) {
    throw signal.aborted ? new ProviderTimeoutError(timeoutMs) : cause;
  }
}

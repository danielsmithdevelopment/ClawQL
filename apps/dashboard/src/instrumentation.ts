/**
 * Next.js boot hook — refuse production managed console when harness / mock
 * flags are set (V1 / audit 8.01). See `lib/managed/prod-harness-refuse.ts`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "edge") return;
  const { assertNoProdManagedHarnessFlagsSync } = await import("@/lib/managed/prod-harness-refuse");
  assertNoProdManagedHarnessFlagsSync();
}

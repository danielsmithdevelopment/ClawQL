/**
 * C17 harness-only preload — disables secret-value scrub for the fault proof.
 * Loaded via --import / --preload into the server process; never product src/.
 */
const raw = process.env.CLAWQL_C17_FAULT?.trim() || "";
if (raw === "disable-secret-scrub") {
  process.env.CLAWQL_DISABLE_SECRET_SCRUB = "1";
  console.error("[c17-fault-preload] CLAWQL_DISABLE_SECRET_SCRUB=1");
}

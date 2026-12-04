/**
 * C18/C19 harness-only preload — disables session IFC for the fault proof.
 * Loaded via --import into the server process; never product src/.
 *
 * Isolates the IFC fault: with session IFC off, a tainted memory_ingest must
 * succeed (turns the fault suite red for the product path). Risk enforce stays
 * at the session default — clawql_settings_update parks under requireMandatePark,
 * but memory_ingest does not.
 */
const raw = process.env.CLAWQL_C18_FAULT?.trim() || "";
if (raw === "disable-session-ifc") {
  process.env.CLAWQL_ENABLE_SESSION_IFC = "0";
  console.error("[c18-fault-preload] CLAWQL_ENABLE_SESSION_IFC=0");
}

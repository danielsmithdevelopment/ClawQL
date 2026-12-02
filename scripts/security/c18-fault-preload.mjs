/**
 * C18/C19 harness-only preload — disables session IFC for the fault proof.
 * Loaded via --import into the server process; never product src/.
 */
const raw = process.env.CLAWQL_C18_FAULT?.trim() || "";
if (raw === "disable-session-ifc") {
  process.env.CLAWQL_ENABLE_SESSION_IFC = "0";
  console.error("[c18-fault-preload] CLAWQL_ENABLE_SESSION_IFC=0");
}

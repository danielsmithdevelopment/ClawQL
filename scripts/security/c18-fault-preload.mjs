/**
 * C18/C19 harness-only preload — disables session IFC for the fault proof.
 * Loaded via --import into the server process; never product src/.
 *
 * Also clears risk-enforce so the IFC fault isolates taint (CC1 parks write
 * natives under risk enforce; without this the ingest would mandate-park and
 * the IFC-off proof would look green for the wrong reason).
 */
const raw = process.env.CLAWQL_C18_FAULT?.trim() || "";
if (raw === "disable-session-ifc") {
  process.env.CLAWQL_ENABLE_SESSION_IFC = "0";
  process.env.CLAWQL_OPERATION_RISK_ENFORCE = "0";
  console.error(
    "[c18-fault-preload] CLAWQL_ENABLE_SESSION_IFC=0 CLAWQL_OPERATION_RISK_ENFORCE=0"
  );
}

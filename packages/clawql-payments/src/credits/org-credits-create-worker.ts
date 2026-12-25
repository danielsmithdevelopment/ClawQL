import { createOrg, listOrgs } from "./org.js";

const orgId = process.env.CLAWQL_WORKER_ORG_ID?.trim();
if (!orgId) {
  throw new Error("CLAWQL_WORKER_ORG_ID is required");
}

const org = await createOrg({ orgId, billingAdminTenantId: `admin-${orgId}` }, process.env);
const listed = (await listOrgs(process.env)).map((row) => row.orgId).sort();
process.stdout.write(`${JSON.stringify({ orgId: org.orgId, listed })}\n`);

#!/usr/bin/env node
/**
 * BILL-11 CI check: pricing page and CLAWQL_PLANS must match stripe-prices.json.
 * Live Stripe dashboard confirmation stays with Daniel.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = join(root, "packages/clawql-payments/src/plans/stripe-prices.json");
const tiersPath = join(root, "packages/clawql-payments/src/plans/tiers.ts");
const pricingLibPath = join(root, "apps/www/src/lib/pricing.ts");
const pricingPagePath = join(root, "apps/www/src/app/pricing/page.tsx");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parsePlanBlock(src, planId) {
  const re = new RegExp(`${planId}:\\s*\\{([\\s\\S]*?)\\n  \\},`);
  const match = src.match(re);
  if (!match) fail(`CLAWQL_PLANS is missing ${planId}`);
  const block = match[1];
  const num = (field) => {
    const m = block.match(new RegExp(`${field}:\\s*([^,\\n]+)`));
    if (!m) fail(`CLAWQL_PLANS.${planId} missing ${field}`);
    const raw = m[1].trim();
    if (raw === "Infinity") return null;
    return Number(raw.replace(/_/g, ""));
  };
  return {
    seats: num("seats"),
    documentsPerMonth: num("documents_per_month"),
    memoryMb: num("memory_mb"),
    inferenceCallsPerMonth: num("inference_calls_per_month"),
  };
}

const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
const tiers = readFileSync(tiersPath, "utf8");
const pricingLib = readFileSync(pricingLibPath, "utf8");
const pricingPage = readFileSync(pricingPagePath, "utf8");

if (!pricingLib.includes("stripe-prices.json")) {
  fail("apps/www/src/lib/pricing.ts must import stripe-prices.json");
}
if (!pricingPage.includes("launchPlans") || !pricingPage.includes("launchCatalog")) {
  fail("pricing page must read launchPlans/launchCatalog from the price file");
}
if (catalog.chargeModelUsage !== false) {
  fail("stripe-prices.json must set chargeModelUsage to false");
}
if (catalog.company !== "Pragmatic Vectors LLC" || catalog.product !== "Ontologiql") {
  fail("stripe-prices.json company/product names are wrong");
}

for (const plan of catalog.plans) {
  const code = parsePlanBlock(tiers, plan.id);
  for (const key of ["seats", "documentsPerMonth", "memoryMb", "inferenceCallsPerMonth"]) {
    if (plan[key] !== code[key]) {
      fail(`limit mismatch for ${plan.id}.${key}: file=${plan[key]} code=${code[key]}`);
    }
  }
  if (!pricingPage.includes(plan.name) && !pricingPage.includes("plan.name")) {
    fail(`pricing page does not render ${plan.name}`);
  }
}

if (pricingPage.includes("5,000 documents/month") || pricingPage.includes("Starter")) {
  fail("pricing page still lists IDP starter limits that are not in CLAWQL_PLANS");
}

console.log("pricing catalog matches CLAWQL_PLANS and the pricing page");

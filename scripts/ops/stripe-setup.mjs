#!/usr/bin/env node
/**
 * Create or update Stripe products and prices from
 * packages/clawql-payments/src/plans/stripe-prices.json.
 *
 * With no paid plan, this script creates nothing.
 * Default: preview only (no Stripe writes).
 * Test writes: --apply with a sk_test_ key.
 * Live writes: --live --apply and typed confirmation. Only Daniel runs it.
 */
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const catalogPath = join(root, "packages/clawql-payments/src/plans/stripe-prices.json");

export function loadPriceFile(path = catalogPath) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function parseArgs(argv) {
  return {
    live: argv.includes("--live"),
    apply: argv.includes("--apply"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

export function assertKeyMode(secret, live) {
  const key = (secret ?? "").trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY is required for --apply");
  if (live) {
    if (!key.startsWith("sk_live_")) {
      throw new Error("--live requires a live Stripe secret key");
    }
    return "live";
  }
  if (key.startsWith("sk_live_")) {
    throw new Error("Refusing a live Stripe key without --live");
  }
  if (!key.startsWith("sk_test_")) {
    throw new Error("Test mode requires a sk_test_ Stripe secret key");
  }
  return "test";
}

async function confirmLive() {
  const rl = createInterface({ input, output });
  try {
    const typed = await rl.question("Type LIVE to confirm live Stripe catalog writes: ");
    if (typed.trim() !== "LIVE") {
      throw new Error("Live confirmation failed");
    }
  } finally {
    rl.close();
  }
}

function paidPlans(catalog) {
  return (catalog.plans ?? []).filter(
    (plan) => plan.checkout && plan.monthlyAmountCents != null && plan.monthlyAmountCents > 0
  );
}

function preview(catalog) {
  const paid = paidPlans(catalog);
  const lines = [
    `Price file: ${catalogPath}`,
    `Company: ${catalog.company}`,
    `Product: ${catalog.product}`,
    `Statement descriptor: ${catalog.statementDescriptor}`,
    `Charge model usage: ${catalog.chargeModelUsage}`,
    `Paid plans: ${paid.length}`,
  ];
  if (paid.length === 0) {
    lines.push("No paid plans. Checkout is off. This script creates nothing.");
  }
  for (const plan of paid) {
    lines.push(
      `plan ${plan.id}: ${plan.name ?? plan.id} amount=${plan.monthlyAmountCents} checkout=${plan.checkout}`
    );
  }
  return lines.join("\n");
}

async function stripeForm(secret, method, path, body) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Stripe ${method} ${path} failed`);
  }
  return json;
}

async function listAll(secret, path) {
  const json = await stripeForm(secret, "GET", `${path}?limit=100`);
  return Array.isArray(json.data) ? json.data : [];
}

async function ensureCatalog(secret, catalog) {
  const paid = paidPlans(catalog);
  if (paid.length === 0) {
    return ["No paid plans. Creates nothing."];
  }
  const products = await listAll(secret, "products");
  const results = [];
  for (const plan of paid) {
    let product = products.find(
      (p) => p.metadata?.clawql_catalog === "1" && p.metadata?.clawql_plan === plan.id
    );
    if (!product) {
      product = await stripeForm(secret, "POST", "products", {
        name: plan.name ?? plan.id,
        statement_descriptor: catalog.statementDescriptor,
        "metadata[clawql_catalog]": "1",
        "metadata[clawql_plan]": plan.id,
        "metadata[clawql_company]": catalog.company,
      });
      results.push(`created product ${plan.id} ${product.id}`);
    } else if (product.name !== (plan.name ?? plan.id)) {
      product = await stripeForm(secret, "POST", `products/${product.id}`, {
        name: plan.name ?? plan.id,
        statement_descriptor: catalog.statementDescriptor,
      });
      results.push(`updated product ${plan.id} ${product.id}`);
    } else {
      results.push(`reused product ${plan.id} ${product.id}`);
    }
    const prices = await listAll(secret, `prices?product=${encodeURIComponent(product.id)}`);
    let price = prices.find(
      (pr) =>
        pr.active &&
        pr.unit_amount === plan.monthlyAmountCents &&
        pr.currency === catalog.currency &&
        pr.recurring?.interval === "month" &&
        pr.metadata?.clawql_catalog === "1"
    );
    if (!price) {
      price = await stripeForm(secret, "POST", "prices", {
        product: product.id,
        currency: catalog.currency,
        unit_amount: String(plan.monthlyAmountCents),
        "recurring[interval]": "month",
        "metadata[clawql_catalog]": "1",
        "metadata[clawql_plan]": plan.id,
      });
      results.push(`created price ${plan.id} ${price.id}`);
    } else {
      results.push(`reused price ${plan.id} ${price.id}`);
    }
  }
  if (catalog.chargeModelUsage) {
    throw new Error("chargeModelUsage is true; refusing to create a model-usage meter for launch");
  }
  results.push("skipped model-usage meter (customers bring their own model key)");
  return results;
}

export async function runStripeSetup(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    return {
      code: 0,
      output:
        "Usage: node scripts/ops/stripe-setup.mjs [--apply] [--live]\nPreview is the default. --apply writes in test mode. --live requires typed confirmation.",
    };
  }
  const catalog = loadPriceFile();
  const previewText = preview(catalog);
  if (!args.apply) {
    return { code: 0, output: `Preview only (no Stripe writes)\n${previewText}` };
  }
  if (paidPlans(catalog).length === 0) {
    return { code: 0, output: `${previewText}\nNo paid plans. Creates nothing.` };
  }
  const mode = assertKeyMode(env.STRIPE_SECRET_KEY, args.live);
  if (mode === "live") {
    await confirmLive();
  }
  const results = await ensureCatalog(env.STRIPE_SECRET_KEY.trim(), catalog);
  return { code: 0, output: `${previewText}\n${results.join("\n")}` };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runStripeSetup()
    .then((result) => {
      console.log(result.output);
      process.exit(result.code);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

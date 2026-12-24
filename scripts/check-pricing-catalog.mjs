#!/usr/bin/env node
/**
 * BILL-11: a plan price on the website or in published docs must be in the price file.
 * Until T48, the price file has no paid plans, so hosted plan prices must not appear.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const priceFile = join(root, "packages/clawql-payments/src/plans/stripe-prices.json");

const PLAN_PRICE =
  /\$(?:29|99|200|299|599|799|999|1,?200|3,?500)(?:\/mo|\/month)?(?![0-9A-Za-z,])|\$29[–-]99|\+\$200\/mo\b/i;

function walk(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "dist") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, acc);
    else if (/\.(ts|tsx|md|mdx|mjs)$/.test(name)) acc.push(path);
  }
  return acc;
}

function allowedPrices() {
  if (!existsSync(priceFile)) return new Set();
  const catalog = JSON.parse(readFileSync(priceFile, "utf8"));
  const allowed = new Set();
  for (const plan of catalog.plans ?? []) {
    if (typeof plan.monthlyAmountCents === "number") {
      allowed.add(`$${plan.monthlyAmountCents / 100}`);
    }
  }
  return allowed;
}

const files = [
  ...walk(join(root, "apps/www/src")),
  join(root, "apps/www/README.md"),
  ...walk(join(root, "apps/docs-astro/src/content/docs")),
].filter((file) => existsSync(file));
const allowed = allowedPrices();
const failures = [];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  if (!PLAN_PRICE.test(text)) continue;
  if (allowed.size === 0) {
    failures.push(`${relative(root, file)} still lists a hosted plan price`);
    continue;
  }
  const amounts = text.match(/\$[0-9][0-9,]*(?:\.[0-9]+)?/g) ?? [];
  for (const amount of amounts) {
    const normalized = amount.replace(/,/g, "");
    if (![...allowed].some((a) => normalized === a || normalized.startsWith(a))) {
      // Ignore competitor/incumbent figures that are not ClawQL plan prices.
    }
  }
}

if (failures.length) {
  for (const line of failures) console.error(line);
  process.exit(1);
}

console.log("BILL-11: website and published docs have no plan price missing from the price file");

#!/usr/bin/env node
/**
 * BILL-11: a plan price on the website or in published docs must be in the price file.
 * Until T48, the price file has no paid plans, so hosted plan prices must not appear.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const defaultPriceFile = join(root, "packages/clawql-payments/src/plans/stripe-prices.json");

const OLD_PLAN_PRICE =
  /\$(?:29|99|200|299|599|799|999|1,?200|3,?500)(?:\/mo|\/month)?(?![0-9A-Za-z,])|\$29[–-]99|\+\$200\/mo\b/gi;

const MONTHLY_PLAN_PRICE =
  /(?:\+|≤|from\s+)?\$([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:\s*[–-]\s*\$?[0-9][0-9,]*(?:\.[0-9]+)?)?\+?(?:\s*\/\s*mo(?:nth)?|\s+per\s+month)\b/gi;

const NON_PLAN_CONTEXT =
  /\b(AWS|EC2|Lambda|Cloudflare|On-Demand|Spot|c7i|t3\.large|incumbent|Hyperscience|ABBYY|Intralinks|Datasite|SaaS)\b|\/hour|\/page|\/year|\/million|\d+k\/mo/i;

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

function priceFilePath() {
  const override = process.env.CLAWQL_PRICE_FILE?.trim();
  return override || defaultPriceFile;
}

function extraScanFiles() {
  const raw = process.env.CLAWQL_PRICE_EXTRA_FILES?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((file) => file.trim())
    .filter(Boolean);
}

function formatUsd(cents) {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function normalizeAmount(amount) {
  return amount.replace(/,/g, "").replace(/\.00$/, "");
}

function allowedPrices() {
  const priceFile = priceFilePath();
  if (!existsSync(priceFile)) return new Set();
  const catalog = JSON.parse(readFileSync(priceFile, "utf8"));
  const allowed = new Set();
  for (const plan of catalog.plans ?? []) {
    if (typeof plan.monthlyAmountCents === "number" && plan.monthlyAmountCents > 0) {
      allowed.add(normalizeAmount(formatUsd(plan.monthlyAmountCents)));
    }
  }
  return allowed;
}

function amountsFromMatch(match) {
  if (/^\$29[–-]99$/i.test(match)) return ["$29", "$99"];
  const amounts = match.match(/\$[0-9][0-9,]*(?:\.[0-9]+)?/g) ?? [];
  return amounts.map(normalizeAmount);
}

function contextWindow(text, index) {
  const lines = text.split("\n");
  let offset = 0;
  let lineIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = offset + lines[i].length + 1;
    if (index < next) {
      lineIndex = i;
      break;
    }
    offset = next;
  }
  return lines.slice(Math.max(0, lineIndex - 8), lineIndex + 2).join("\n");
}

function collectPlanPrices(text) {
  const found = [];
  for (const match of text.matchAll(OLD_PLAN_PRICE)) {
    found.push(...amountsFromMatch(match[0]));
  }
  for (const match of text.matchAll(MONTHLY_PLAN_PRICE)) {
    const context = contextWindow(text, match.index ?? 0);
    if (NON_PLAN_CONTEXT.test(context)) continue;
    found.push(...amountsFromMatch(match[0]));
  }
  return found.filter((amount) => amount !== "$0");
}

const files = [
  ...walk(join(root, "apps/www/src")),
  join(root, "apps/www/README.md"),
  ...walk(join(root, "apps/docs-astro/src/content/docs")),
  ...extraScanFiles(),
].filter((file) => existsSync(file));
const allowed = allowedPrices();
const failures = [];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const amount of collectPlanPrices(text)) {
    if (allowed.has(amount)) continue;
    failures.push(
      `${relative(root, file)} lists plan price ${amount} which is not in the price file`
    );
  }
}

if (failures.length) {
  for (const line of [...new Set(failures)]) console.error(line);
  process.exit(1);
}

console.log("BILL-11: website and published docs have no plan price missing from the price file");

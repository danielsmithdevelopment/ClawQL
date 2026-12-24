#!/usr/bin/env node
/**
 * BILL-11: a plan price on the website or in published docs must be in the price file.
 * Until T48, the price file has no paid plans, so hosted plan prices must not appear.
 *
 * Self-test: node scripts/check-pricing-catalog.mjs --self-test
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const defaultPriceFile = join(root, "packages/clawql-payments/src/plans/stripe-prices.json");

const OLD_PLAN_PRICE =
  /\$(?:29|99|200|299|599|799|999|1,?200|3,?500)(?:\/mo|\/month)?(?![0-9A-Za-z,])|\$29[–-]99|\+\$200\/mo\b/gi;

const MONTHLY_PLAN_PRICE =
  /(?:\+|≤|from\s+)?\$([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:\s*[–-]\s*\$?[0-9][0-9,]*(?:\.[0-9]+)?)?\+?(?:\s*\/\s*mo(?:nth)?|\s+per\s+month|\s+a\s+month|\s+monthly|\s+per\s+user\s+per\s+month|\/user\/mo)\b/gi;

const YEARLY_PLAN_PRICE = /\$([0-9]{2,}(?:,[0-9]{3})*)\/year\b/gi;

const USD_PER_MONTH = /\b([0-9]{1,4})\s+USD\s+per\s+month\b/gi;

const PRICE_PERIOD_OBJECT =
  /price:\s*['"]\$([0-9]+(?:\.[0-9]+)?)['"][\s\S]{0,120}?period:\s*['"]\/mo['"]|period:\s*['"]\/mo['"][\s\S]{0,120}?price:\s*['"]\$([0-9]+(?:\.[0-9]+)?)['"]/gi;

function normalizeLine(line) {
  return line.trim();
}

function hostedFreeTrialHit(text) {
  if (/\bfree\s+trial\s+for\s+hosted\b/i.test(text)) return true;
  if (!/\bfree\s+trial\b/i.test(text)) return false;
  return /\b(hosted|managed\s+clawql|clawql\s+cloud|managed\s+hosting)\b/i.test(text);
}

/** Exact normalized lines that may mention dollar amounts without being ClawQL hosted list prices. */
const ALLOWED_PRICE_LINE_SEEDS = [
  "that already spend $500–2k/mo on SaaS and need agent memory plus document intelligence.",
  "cost: '$0.02–$0.10/page · median enterprise ~$150K/year + implementation',",
  "model: '$0.40–$0.85/page (VDR)',",
  "cost: '$15K–$200K+ per deal · no document pipeline',",
  "Your IDP costs $150,000/year.",
  "Requests: $0.20/million (after 1M/month free)",
  "$0.0832/hour  =~  $60.74/month if run continuously",
  "(a c7i.xlarge at $130/mo On-Demand runs $15-25/mo on Spot)",
  "TOTAL: ~$115/month",
  "TOTAL: ~$153/month",
  "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted pricing is not announced yet. Request access.                                                                                                                                |",
  "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted pricing is not announced yet. Request access.                                                                                                                                                 |",
  "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted ClawQL pricing is not announced yet.                                                                                                                                                 |",
  "- VDR incumbents charge $10,000–$200,000+/year with no pipeline integration. IDP vendors charge $0.50–1.50/page.",
  "detail: 'Approved at $52,000, executed at $520,000 — mandate digests refuse.',",
];
export const ALLOWED_PRICE_LINES = new Set(ALLOWED_PRICE_LINE_SEEDS.map(normalizeLine));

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

export function priceFilePath() {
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

export function allowedPrices() {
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

function amountsFromDollarMatch(match) {
  if (/^\$29[–-]99$/i.test(match)) return ["$29", "$99"];
  const amounts = match.match(/\$[0-9][0-9,]*(?:\.[0-9]+)?/g) ?? [];
  return amounts.map(normalizeAmount);
}

function amountsFromUsdPerMonth(match) {
  const m = /\b([0-9]{1,4})\s+USD\s+per\s+month\b/i.exec(match);
  return m ? [normalizeAmount(`$${m[1]}`)] : [];
}

function amountsFromYearly(match) {
  const amounts = match.match(/\$[0-9][0-9,]*(?:,[0-9]{3})*/g) ?? [];
  return amounts.map(normalizeAmount);
}

/** Collect hosted-plan price amounts and hosted free-trial violations from file text. */
export function collectPricingViolations(text) {
  const amounts = [];
  const hostedFreeTrial = [];
  const lines = text.split("\n");

  if (hostedFreeTrialHit(text)) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (hostedFreeTrialHit(line)) {
        hostedFreeTrial.push({ line: i + 1, excerpt: normalizeLine(line).slice(0, 160) });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = normalizeLine(line);
    if (ALLOWED_PRICE_LINES.has(trimmed)) continue;

    for (const match of line.matchAll(OLD_PLAN_PRICE)) {
      amounts.push(...amountsFromDollarMatch(match[0]));
    }
    for (const match of line.matchAll(MONTHLY_PLAN_PRICE)) {
      amounts.push(...amountsFromDollarMatch(match[0]));
    }
    for (const match of line.matchAll(YEARLY_PLAN_PRICE)) {
      amounts.push(...amountsFromYearly(match[0]));
    }
    for (const match of line.matchAll(USD_PER_MONTH)) {
      amounts.push(...amountsFromUsdPerMonth(match[0]));
    }

    const pair = `${line}\n${lines[i + 1] ?? ""}`;
    for (const match of pair.matchAll(PRICE_PERIOD_OBJECT)) {
      const raw = match[1] ?? match[2];
      if (raw) amounts.push(normalizeAmount(`$${raw}`));
    }
    for (const match of line.matchAll(PRICE_PERIOD_OBJECT)) {
      const raw = match[1] ?? match[2];
      if (raw) amounts.push(normalizeAmount(`$${raw}`));
    }
  }

  return {
    amounts: [...new Set(amounts.filter((a) => a !== "$0"))],
    hostedFreeTrial,
  };
}

function selfTest() {
  const allowed = new Set(["$111"]);
  const mustFail = [
    "List price is $49 per user per month for hosted teams.",
    "Teams can start at $49 a month.",
    "Teams plan: $49 monthly.",
    "Annual prepay $588/year for hosted.",
    "Per-seat $49/user/mo on managed hosting.",
    "49 USD per month for hosted ClawQL Cloud.",
    "  price: '$49',\n  period: '/mo',",
    "Cloudflare Workers tier at $49/mo for hosted gateway.",
    "We offer a free trial for hosted accounts this quarter.",
    "Planted hosted plan price: $49/mo",
    "| **Total**       | $8k–15k+/mo incumbents vs **≤$799/mo** Dedicated + Security Pack |",
    "2. **Gateway + memory** — Developer $29/mo, Teams $99/mo (unlimited MCP executions + vault + Onyx; no IDP)",
    "3. **IDP plugin bundle** — Starter $299/mo, Business $599/mo, Professional $1,200/mo (document processing + VDR)",
    "4. **Enterprise** — from $3,500/mo (dedicated node, custom fine-tune, Sovereign Security Pack included)",
    "**Sovereign Security Pack** (+$200/mo on any paid tier) bundles Kata isolation, WORM Merkle audit, Panguard ATR.",
  ];
  for (const fixture of mustFail) {
    const { amounts, hostedFreeTrial } = collectPricingViolations(fixture);
    const badAmounts = amounts.filter((a) => !allowed.has(a));
    if (!badAmounts.length && !hostedFreeTrial.length) {
      throw new Error(`self-test expected violation for fixture: ${fixture.slice(0, 80)}`);
    }
  }

  const clean = collectPricingViolations(
    [
      "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted pricing is not announced yet. Request access.                                                                                                                                |",
      "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted pricing is not announced yet. Request access.                                                                                                                                                 |",
      "| **Cost reduction**          | Replaces $8,000–15,000+/month incumbent stacks. Hosted ClawQL pricing is not announced yet.                                                                                                                                                 |",
    ].join("\n")
  );
  if (clean.amounts.length) {
    throw new Error(`self-test expected allowlisted incumbent line to pass, got ${clean.amounts}`);
  }

  console.log("check-pricing-catalog self-test OK");
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

export function pricingScanFiles() {
  return [
    ...walk(join(root, "apps/www/src")),
    join(root, "apps/www/README.md"),
    ...walk(join(root, "apps/docs-astro/src/content/docs")),
    ...extraScanFiles(),
  ].filter((file) => existsSync(file));
}

const files = pricingScanFiles();
const allowed = allowedPrices();
const failures = [];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  const { amounts, hostedFreeTrial } = collectPricingViolations(text);
  for (const row of hostedFreeTrial) {
    failures.push(
      `${relative(root, file)}:${row.line} mentions a hosted free trial (${row.excerpt})`
    );
  }
  for (const amount of amounts) {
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

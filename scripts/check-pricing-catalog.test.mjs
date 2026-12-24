#!/usr/bin/env node
/**
 * BILL-11 fixture: one paid plan in the price file, and planted monthly
 * price phrases that must fail until they appear in the price file.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { collectPricingViolations } from "./check-pricing-catalog.mjs";

const checker = fileURLToPath(new URL("./check-pricing-catalog.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "clawql-pricing-catalog-"));
const priceFile = join(dir, "stripe-prices.json");
const plantedFile = join(dir, "planted-price.md");

const PLANTED_PHRASES = [
  "$49 per user per month",
  "$49 a month",
  "$49 monthly",
  "$588/year",
  "$49/user/mo",
  "49 USD per month",
  "price: '$49',\n  period: '/mo',",
  "Cloudflare edge tier $49/mo for managed hosting.",
  "free trial for hosted",
];

writeFileSync(
  priceFile,
  JSON.stringify({
    currency: "usd",
    plans: [{ id: "clock-small", monthlyAmountCents: 111, checkout: true }],
  })
);

function run(extraFiles) {
  return spawnSync(process.execPath, [checker], {
    encoding: "utf8",
    env: {
      ...process.env,
      CLAWQL_PRICE_FILE: priceFile,
      CLAWQL_PRICE_EXTRA_FILES: extraFiles,
    },
  });
}

function assertPlantedPhrase(phrase) {
  const { amounts, hostedFreeTrial } = collectPricingViolations(phrase);
  const allowed = new Set(["$111"]);
  const badAmounts = amounts.filter((a) => !allowed.has(a));
  if (!badAmounts.length && !hostedFreeTrial.length) {
    throw new Error(`expected planted phrase to violate BILL-11: ${phrase.slice(0, 100)}`);
  }
}

try {
  for (const phrase of PLANTED_PHRASES) {
    assertPlantedPhrase(phrase);
  }

  writeFileSync(plantedFile, "Hosted list price is not announced.\n");
  const clean = run(plantedFile);
  if (clean.status !== 0) {
    console.error(clean.stdout);
    console.error(clean.stderr);
    throw new Error("expected clean fixture with one paid plan to pass");
  }

  writeFileSync(plantedFile, "Planted hosted plan price: $49/mo\n");
  const planted = run(plantedFile);
  if (planted.status === 0) {
    throw new Error("expected planted $49/mo to fail when it is not in the price file");
  }
  if (!`${planted.stderr}`.includes("plan price $49 which is not in the price file")) {
    console.error(planted.stderr);
    throw new Error("expected failure text for planted $49");
  }

  writeFileSync(plantedFile, "Try our free trial for hosted teams.\n");
  const trial = run(plantedFile);
  if (trial.status === 0) {
    throw new Error("expected hosted free trial copy to fail");
  }
  if (!`${trial.stderr}`.includes("hosted free trial")) {
    console.error(trial.stderr);
    throw new Error("expected hosted free trial failure text");
  }

  writeFileSync(plantedFile, "Catalog price from the file: $1.11/mo\n");
  const allowed = run(plantedFile);
  if (allowed.status !== 0) {
    console.error(allowed.stdout);
    console.error(allowed.stderr);
    throw new Error("expected $1.11/mo to pass when the price file lists 111 cents");
  }

  const self = spawnSync(process.execPath, [checker, "--self-test"], { encoding: "utf8" });
  if (self.status !== 0) {
    console.error(self.stderr);
    throw new Error("check-pricing-catalog --self-test failed");
  }

  console.log("BILL-11 fixture: planted phrases fail; catalog $1.11/mo passes");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
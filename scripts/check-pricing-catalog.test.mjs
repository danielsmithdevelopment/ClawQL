#!/usr/bin/env node
/**
 * BILL-11 fixture: one paid plan in the price file, and a planted monthly
 * price that is not one of the unpublished old catalog amounts.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("./check-pricing-catalog.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "clawql-pricing-catalog-"));
const priceFile = join(dir, "stripe-prices.json");
const plantedFile = join(dir, "planted-price.md");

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

try {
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

  writeFileSync(plantedFile, "Catalog price from the file: $1.11/mo\n");
  const allowed = run(plantedFile);
  if (allowed.status !== 0) {
    console.error(allowed.stdout);
    console.error(allowed.stderr);
    throw new Error("expected $1.11/mo to pass when the price file lists 111 cents");
  }

  console.log("BILL-11 fixture: planted $49/mo fails; catalog $1.11/mo passes");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

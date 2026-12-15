#!/usr/bin/env node
/**
 * Seed Org A (Ana billing admin + Max member) and Org B (Bo billing admin).
 *
 * Today: writes redacted-friendly job artifacts for subsequent steps.
 * Follow-up: call live managed APIs / Supabase Admin once console+supabase profiles are up.
 *
 * Never prints API keys or session tokens to stdout. Writes once-tokens under
 * EVIDENCE_DIR as `*.secrets.json` for same-job reuse; the GHA workflow must
 * strip those files before uploading evidence artifacts.
 */
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const EVIDENCE_DIR =
  process.env.CLAWQL_STAGING_EVIDENCE_DIR?.trim() || join(ROOT, "evidence");

function onceToken(label) {
  return `stg_${label}_${randomBytes(16).toString("hex")}`;
}

function redact(value) {
  if (!value || typeof value !== "string") return "";
  if (value.length <= 8) return "***";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function sha256(s) {
  return createHash("sha256").update(s).digest("hex");
}

mkdirSync(EVIDENCE_DIR, { recursive: true });
mkdirSync(join(EVIDENCE_DIR, "AUTH-09"), { recursive: true });
mkdirSync(join(EVIDENCE_DIR, "HOME-01"), { recursive: true });
mkdirSync(join(EVIDENCE_DIR, "SEC-07"), { recursive: true });
mkdirSync(join(EVIDENCE_DIR, "AUD-03"), { recursive: true });

const anaKey = onceToken("ana");
const maxKey = onceToken("max");
const boKey = onceToken("bo");
const anaSession = onceToken("sess_ana");
const maxSession = onceToken("sess_max");
const boSession = onceToken("sess_bo");

const orgs = {
  seededAt: new Date().toISOString(),
  mode: process.env.CLAWQL_STAGING_SEED_MODE?.trim() || "stub",
  note:
    "stub mode: synthetic IDs/tokens for CI wiring. Replace with live createOrg + Supabase users when console/supabase profiles run.",
  orgA: {
    orgId: "org-a",
    displayName: "Org A",
    billingAdmin: {
      name: "Ana",
      email: "ana@org-a.example",
      tenantId: "tenant_ana",
      role: "billing_admin",
    },
    members: [
      {
        name: "Max",
        email: "max@org-a.example",
        tenantId: "tenant_max",
        role: "member",
      },
    ],
  },
  orgB: {
    orgId: "org-b",
    displayName: "Org B",
    billingAdmin: {
      name: "Bo",
      email: "bo@org-b.example",
      tenantId: "tenant_bo",
      role: "billing_admin",
    },
    members: [],
  },
};

const publicSummary = {
  ...orgs,
  apiKeyFingerprints: {
    ana: sha256(anaKey).slice(0, 16),
    max: sha256(maxKey).slice(0, 16),
    bo: sha256(boKey).slice(0, 16),
  },
  sessionFingerprints: {
    ana: sha256(anaSession).slice(0, 16),
    max: sha256(maxSession).slice(0, 16),
    bo: sha256(boSession).slice(0, 16),
  },
  redactedPreview: {
    anaApiKey: redact(anaKey),
    maxApiKey: redact(maxKey),
    boApiKey: redact(boKey),
  },
};

const secrets = {
  orgA: {
    orgId: "org-a",
    ana: { apiKey: anaKey, sessionToken: anaSession },
    max: { apiKey: maxKey, sessionToken: maxSession },
  },
  orgB: {
    orgId: "org-b",
    bo: { apiKey: boKey, sessionToken: boSession },
  },
};

writeFileSync(join(EVIDENCE_DIR, "orgs.json"), `${JSON.stringify(publicSummary, null, 2)}\n`);
writeFileSync(
  join(EVIDENCE_DIR, "orgs.secrets.json"),
  `${JSON.stringify(secrets, null, 2)}\n`
);

// Per-ID evidence stubs for the smoke matrix.
const matrix = JSON.parse(
  readFileSync(join(ROOT, "matrix", "smoke-ids.json"), "utf8")
);
for (const row of matrix.smokeIds) {
  const dir = join(EVIDENCE_DIR, row.id);
  writeFileSync(
    join(dir, "result.json"),
    `${JSON.stringify(
      {
        id: row.id,
        status: row.status,
        note: row.note,
        orgSeed: "orgs.json",
        harness: "CLAWQL_E2E_HARNESS must remain unset",
        acmeFixtures: "must not appear on empty-org HOME",
        at: new Date().toISOString(),
      },
      null,
      2
    )}\n`
  );
}

// Safe stdout only — fingerprints, never raw secrets.
process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      evidenceDir: EVIDENCE_DIR,
      orgIds: ["org-a", "org-b"],
      apiKeyFingerprints: publicSummary.apiKeyFingerprints,
    },
    null,
    2
  ) + "\n"
);

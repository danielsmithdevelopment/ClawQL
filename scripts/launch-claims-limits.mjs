/**
 * Guard for T37 limit and negative claims.
 * A later page pass must not remove or upgrade these statements.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LIMIT_CLAIMS = [
  {
    id: "U1",
    status: "not-published",
    claimIncludes: ["None published", "Order Form only"],
    surfaces: [
      {
        path: "apps/www/src/app/pricing/page.tsx",
        mustInclude: ["SLA: None published", "Order Form only"],
      },
    ],
  },
  {
    id: "U2",
    status: "not-published",
    claimIncludes: ["No numerical Monthly Uptime Percentage"],
    surfaces: [
      {
        path: "docs/legal/DRAFT-service-level.md",
        mustInclude: ["No numerical Monthly Uptime Percentage"],
      },
    ],
  },
  {
    id: "U3",
    status: "not-published",
    claimIncludes: ["no uptime percentage"],
    surfaces: [
      {
        path: "docs/legal/DRAFT-terms-of-service.md",
        mustInclude: ["No uptime percentage"],
      },
    ],
  },
  {
    id: "U4",
    status: "accurate-limit",
    claimIncludes: ["live probe", "not an SLA calculator"],
    surfaces: [
      {
        path: "apps/www/src/app/status/page.tsx",
        mustInclude: ["Live probe"],
        mustNotInclude: ["SLA calculator", "uptime percentage"],
      },
    ],
  },
  {
    id: "R4",
    status: "accurate-limit",
    claimIncludes: ["Optional hardware attestation"],
    surfaces: [
      {
        path: "README.md",
        mustInclude: ["optional hardware attestation"],
      },
    ],
  },
  {
    id: "R11",
    status: "accurate-limit",
    claimIncludes: ["Optional hardware attestation", "software-simulated today"],
    surfaces: [
      {
        path: "apps/www/src/lib/site.ts",
        mustInclude: ["optional hardware attestation", "software-simulated today"],
      },
    ],
  },
  {
    id: "D2",
    status: "not-published",
    claimIncludes: ["not published"],
    surfaces: [
      {
        path: "apps/www/src/app/data-handling/page.tsx",
        mustInclude: ["GA region(s) not published", "Managed GA region(s) are"],
      },
    ],
  },
  {
    id: "D3",
    status: "not-published",
    claimIncludes: ["not published as an SLA"],
    surfaces: [
      {
        path: "apps/www/src/app/data-handling/page.tsx",
        mustInclude: ["Retention window is not published as an SLA"],
      },
    ],
  },
  {
    id: "D5",
    status: "accurate-limit",
    claimIncludes: ["do not train models"],
    surfaces: [
      {
        path: "apps/www/src/app/data-handling/page.tsx",
        mustInclude: [
          "Train models on your data",
          "no such program exists today",
        ],
      },
    ],
  },
  {
    id: "D14",
    status: "accurate-limit",
    claimIncludes: ["planned", "no FedRAMP", "no production multi-tenant GA"],
    surfaces: [
      {
        path: "apps/www/src/app/cloud/page.tsx",
        mustInclude: [
          "Bring-your-own-cloud / hardware TEE:",
          "planned",
          "We do not claim production multi-tenant GA or",
          "FedRAMP authorization today",
        ],
      },
    ],
  },
  {
    id: "D16",
    status: "accurate-limit",
    claimIncludes: ["No FedRAMP authorization today", "no SOC 2 Type II report today"],
    surfaces: [
      {
        path: "apps/www/src/app/enterprise/page.tsx",
        mustInclude: ["No FedRAMP authorization today.", "No SOC 2 Type II report today"],
      },
    ],
  },
  {
    id: "D17",
    status: "accurate-limit",
    claimIncludes: ["No FedRAMP or SOC 2 Type II report today"],
    surfaces: [
      {
        path: "apps/www/src/app/governance/page.tsx",
        mustInclude: ["No FedRAMP or SOC 2 Type II report today."],
      },
    ],
  },
  {
    id: "D19",
    status: "accurate-limit",
    claimIncludes: ["No FedRAMP authorization"],
    surfaces: [
      {
        path: "apps/www/src/app/inference/page.tsx",
        mustInclude: ["not a claim of unlimited production capacity or", "FedRAMP authorization"],
      },
    ],
  },
  {
    id: "P3",
    status: "accurate-limit",
    claimIncludes: ["walkthrough video is a placeholder"],
    surfaces: [
      {
        path: "apps/www/src/app/benchmarks/page.tsx",
        mustInclude: ["BenchmarksLanding"],
      },
      {
        path: "apps/www/src/lib/gateway-benchmarks.ts",
        mustInclude: ["export const BENCHMARK_VIDEO_SRC: string | null = null", "placeholderLabel: 'Walkthrough video'"],
      },
    ],
  },
  {
    id: "P8",
    status: "accurate-limit",
    claimIncludes: ["program-outcome roots are planned"],
    surfaces: [
      {
        path: "apps/www/src/app/industries/government/page.tsx",
        mustInclude: ["program-outcome roots are planned"],
      },
    ],
  },
  {
    id: "P9",
    status: "accurate-limit",
    claimIncludes: ["SOC 2 evidence collection"],
    surfaces: [
      {
        path: "apps/www/src/lib/industries/insurance.ts",
        mustInclude: ["32-module security curriculum for SOC 2 evidence collection"],
        mustNotInclude: ["SOC 2 Type II report"],
      },
    ],
  },
  {
    id: "P15",
    status: "accurate-limit",
    claimIncludes: ["labeled mock"],
    surfaces: [
      {
        path: "apps/www/src/components/sections/cost-plus-drugs-demo-landing.tsx",
        mustInclude: ["mock"],
      },
    ],
  },
  {
    id: "G1",
    status: "accurate-limit",
    claimIncludes: ["does not claim every hostname is live"],
    surfaces: [
      {
        path: "docs/getting-started/cloud.md",
        mustInclude: ["does **not** claim that every hostname is already live"],
      },
    ],
  },
  {
    id: "L1",
    status: "not-published",
    claimIncludes: ["still landing"],
    surfaces: [
      {
        path: "docs/launch/stage-pages-draft.md",
        mustInclude: ["Do not publish", "Never describe a later stage as available"],
      },
    ],
  },
  {
    id: "L2",
    status: "not-published",
    claimIncludes: ["are not available"],
    surfaces: [
      {
        path: "docs/launch/stage-pages-draft.md",
        mustInclude: ["Stage 2 — not available", "are **not available** at Stage 1"],
      },
    ],
  },
  {
    id: "L3",
    status: "not-published",
    claimIncludes: ["are not available"],
    surfaces: [
      {
        path: "docs/launch/stage-pages-draft.md",
        mustInclude: ["Stage 3 — not available", "Ontologiql Local are **not available**"],
      },
    ],
  },
];

function parseClaimRows(text) {
  const rows = new Map();
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 6) continue;
    if (cells[0] === "ID" || /^[-: ]+$/.test(cells[0])) continue;
    rows.set(cells[0], {
      id: cells[0],
      claim: cells[2],
      status: cells[3],
    });
  }
  return rows;
}

export function collectLimitClaimViolations(root) {
  const errors = [];
  const claimsPath = join(root, "docs/launch/claims-list.md");
  if (!existsSync(claimsPath)) {
    errors.push("missing docs/launch/claims-list.md");
    return errors;
  }
  const rows = parseClaimRows(readFileSync(claimsPath, "utf8"));

  for (const spec of LIMIT_CLAIMS) {
    const row = rows.get(spec.id);
    if (!row) {
      errors.push(`${spec.id}: limit or negative claim is missing from the claims list`);
      continue;
    }
    if (row.status !== spec.status) {
      errors.push(
        `${spec.id}: status must stay ${spec.status}, found ${row.status}`
      );
    }
    for (const needle of spec.claimIncludes) {
      if (!row.claim.toLowerCase().includes(needle.toLowerCase())) {
        errors.push(`${spec.id}: claim wording was removed or upgraded; missing "${needle}"`);
      }
    }
    for (const surface of spec.surfaces) {
      const abs = join(root, surface.path);
      if (!existsSync(abs)) {
        errors.push(`${spec.id}: surface missing: ${surface.path}`);
        continue;
      }
      const text = readFileSync(abs, "utf8");
      for (const needle of surface.mustInclude ?? []) {
        if (!text.includes(needle)) {
          errors.push(`${spec.id}: ${surface.path} no longer states "${needle}"`);
        }
      }
      for (const needle of surface.mustNotInclude ?? []) {
        if (text.includes(needle)) {
          errors.push(`${spec.id}: ${surface.path} upgraded the limit with "${needle}"`);
        }
      }
    }
  }

  return errors;
}

/**
 * Static agent-discovery documents for Astro cutover (D2 follow-up).
 * Next still serves these via App Router; Astro must ship them as static files
 * under public/.well-known/ or agent discovery breaks on DNS flip.
 *
 * Run from apps/docs-astro/: node scripts/generate-well-known.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "../..");
const wellKnown = path.join(appRoot, "public", ".well-known");

function siteOrigin() {
  const raw =
    process.env.PUBLIC_SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    "https://docs.clawql.com";
  return raw.replace(/\/$/, "");
}

function packageVersion() {
  // clawql-mcp is the monorepo root package (not packages/clawql-mcp/).
  const pkgPath = path.join(repoRoot, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`generate-well-known: cannot read ${pkgPath}: ${msg}`);
  }
  if (typeof pkg.version !== "string" || !pkg.version.trim()) {
    throw new Error(`generate-well-known: root package.json missing version (${pkgPath})`);
  }
  return pkg.version.trim();
}

function getApiCatalogLinkset(origin) {
  const base = origin.replace(/\/$/, "");
  return {
    linkset: [
      {
        anchor: `${base}/`,
        "service-desc": [
          {
            href: `${base}/openapi.json`,
            type: "application/openapi+json",
          },
          {
            href: "https://raw.githubusercontent.com/danielsmithdevelopment/ClawQL/main/providers/github/openapi.yaml",
            type: "application/yaml",
          },
        ],
        "service-doc": [
          { href: `${base}/tools`, type: "text/html" },
          { href: `${base}/spec-configuration`, type: "text/html" },
        ],
        status: [{ href: `${base}/api/health`, type: "application/json" }],
      },
    ],
  };
}

function getAcpDiscovery(origin) {
  return {
    protocol: {
      name: "acp",
      version: "2026-01-30",
      supported_versions: ["2026-01-30"],
      documentation_url: "https://agenticcommerce.dev",
    },
    api_base_url: origin,
    transports: ["rest", "mcp", "a2a"],
    capabilities: {
      services: ["checkout", "orders", "delegate_payment"],
      extensions: [
        {
          name: "fulfillment",
          spec: "https://agenticcommerce.dev/specs/fulfillment",
          schema: "https://agenticcommerce.dev/schemas/fulfillment.json",
        },
      ],
    },
  };
}

function getAgentCard(origin, version) {
  const a2aUrl = process.env.A2A_JSONRPC_URL?.trim() || `${origin}/a2a`;
  const mcpUrl =
    process.env.NEXT_PUBLIC_MCP_STREAMABLE_HTTP_URL?.trim() ||
    process.env.MCP_SERVER_CARD_STREAMABLE_HTTP_URL?.trim() ||
    process.env.PUBLIC_MCP_STREAMABLE_HTTP_URL?.trim();

  const baseInterfaces = [
    {
      url: a2aUrl,
      protocol_binding: "JSONRPC",
      protocol_version: "1.0",
    },
    {
      url: `${origin}/openapi.json`,
      protocol_binding: "REST",
      protocol_version: "3.1",
    },
    {
      url: origin,
      protocol_binding: "HTTPS",
      protocol_version: "1.1",
    },
  ];
  if (mcpUrl) {
    baseInterfaces.splice(1, 0, {
      url: mcpUrl,
      protocol_binding: "HTTP",
      protocol_version: "2025-11-25",
    });
  }

  return {
    name: "ClawQL",
    description:
      "Agentic Gateway — Foundational Platform for Auditable Production AI. Search and execute across OpenAPI sources with audit, cache, optional vault memory, native Stripe + x402 + MPP + AP2 + ACP payments (plus PayPal Orders and Adyen Checkout), and defense-in-depth controls.",
    version,
    url: a2aUrl,
    provider: {
      organization: "ClawQL",
      url: origin,
    },
    documentationUrl: `${origin}/agent-setup`,
    iconUrl: `${origin}/ClawQL-logo.jpeg`,
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    supported_interfaces: baseInterfaces,
    supportedInterfaces: baseInterfaces,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    skills: [
      {
        id: "search_execute",
        name: "Search and execute APIs",
        description:
          "Discover operationIds via search, then execute OpenAPI operations through the ClawQL Agentic Gateway with audit and policy enforcement.",
        tags: ["mcp", "openapi", "search", "execute"],
      },
      {
        id: "vault_memory",
        name: "Vault memory recall and ingest",
        description:
          "Persist and recall Obsidian vault context across agent sessions when memory tools are enabled.",
        tags: ["memory", "vault", "obsidian"],
      },
    ],
    openApiUrl: `${origin}/openapi.json`,
    skillsUrl: `${origin}/.well-known/agent-skills/index.json`,
    metadata: {
      mcpServerCard: `${origin}/.well-known/mcp/server-card.json`,
      payments: `${origin}/.well-known/payments.json`,
      authMd: `${origin}/auth.md`,
    },
  };
}

function writeJson(relPath, value) {
  const abs = path.join(wellKnown, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  console.log(`[well-known] Wrote public/.well-known/${relPath}`);
}

function main() {
  const origin = siteOrigin();
  const version = packageVersion();

  // Prefer skills index from the dual-write generator when present; else empty shell.
  const skillsIndexSrc = path.join(
    repoRoot,
    "apps/docs/src/generated/agent-skills-index.json"
  );
  if (fs.existsSync(skillsIndexSrc)) {
    fs.mkdirSync(path.join(wellKnown, "agent-skills"), { recursive: true });
    fs.copyFileSync(skillsIndexSrc, path.join(wellKnown, "agent-skills", "index.json"));
    console.log("[well-known] Copied agent-skills/index.json from Next generated index");
  } else {
    writeJson("agent-skills/index.json", {
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: [],
    });
  }

  writeJson("agent-card.json", getAgentCard(origin, version));
  writeJson("acp.json", getAcpDiscovery(origin));
  // RFC 9727 path has no .json suffix.
  writeJson("api-catalog", getApiCatalogLinkset(origin));
}

main();

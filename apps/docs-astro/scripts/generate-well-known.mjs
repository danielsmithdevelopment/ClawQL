/**
 * Static agent-discovery documents + Pages edge headers for Astro (D2).
 *
 * Regenerates every prebuild — outputs under public/ are gitignored so they
 * cannot drift from this script. functions/link-header.ts is also regenerated
 * so Link targets stay identical between _headers and Accept:markdown responses.
 *
 * Intentionally NOT published on Astro (Worker leftovers that fail RFC checks
 * or advertise missing services — track before DNS flip):
 * - /.well-known/oauth-authorization-server (Google issuer ≠ docs origin)
 * - /.well-known/openid-configuration (same)
 * - /.well-known/ucp (advertises shopping + /mcp that do not exist here)
 *
 * Kept: oauth-protected-resource (resource = this origin).
 *
 * Run: node scripts/generate-well-known.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "../..");
const publicDir = path.join(appRoot, "public");
const wellKnown = path.join(publicDir, ".well-known");
const functionsDir = path.join(appRoot, "functions");

const AP2_EXTENSION_URI =
  "https://github.com/google-agentic-commerce/ap2/tree/v0.1";

/** Relative Link targets — must resolve under dist/ after build. */
const LINK_RELATIVE_TARGETS = [
  "/sitemap.xml",
  "/llms.txt",
  "/AGENTS.md",
  "/auth.md",
  "/.well-known/api-catalog",
  "/.well-known/agent-card.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/agent-skills/index.json",
  "/openapi.json",
  "/.well-known/acp.json",
  "/.well-known/payments.json",
  "/api/health",
];

function siteOrigin() {
  const raw =
    process.env.PUBLIC_SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    "https://docs.ontologiql.com";
  return raw.replace(/\/$/, "");
}

function envString(key) {
  const v = process.env[key];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function packageVersion() {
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

/** Template fragments; `${origin}` is substituted for _headers / left for the TS module. */
function linkHeaderTemplateLines() {
  return [
    "<${origin}/sitemap.xml>; rel=\"sitemap\"",
    "</llms.txt>; rel=\"alternate\"; type=\"text/plain\"",
    "</AGENTS.md>; rel=\"alternate\"; type=\"text/markdown\"",
    "</auth.md>; rel=\"alternate\"; type=\"text/markdown\"",
    "</.well-known/api-catalog>; rel=\"api-catalog\"",
    "</.well-known/agent-card.json>; rel=\"agent-card\"; type=\"application/json\"",
    "</.well-known/mcp/server-card.json>; rel=\"service-desc\"",
    "</.well-known/agent-skills/index.json>; rel=\"related\"; type=\"application/json\"",
    "</openapi.json>; rel=\"service-desc\"; type=\"application/openapi+json\"",
    "</.well-known/acp.json>; rel=\"alternate\"; type=\"application/json\"",
    "</.well-known/payments.json>; rel=\"payment-method\"",
    "<${origin}>; rel=\"service-doc\"",
    "</auth.md>; rel=\"describedby\"",
    // Docs-site availability probe only — not the ClawQL gateway / MCP process.
    "<${origin}/api/health>; rel=\"status\"",
  ];
}

function linkHeaderConcrete(origin) {
  return linkHeaderTemplateLines().map((line) =>
    line.replaceAll("${origin}", origin),
  );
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
    name: "Ontologiql",
    description:
      "Ontologiql (built on ClawQL) — Agentic Gateway as the Foundational Platform for Auditable Production AI. Search and execute across OpenAPI sources with audit, cache, optional vault memory, native Stripe + x402 + MPP + AP2 + ACP payments (plus PayPal Orders and Adyen Checkout), and defense-in-depth controls.",
    version,
    url: a2aUrl,
    provider: {
      organization: "Ontologiql",
      url: origin,
    },
    documentationUrl: `${origin}/agent-setup`,
    iconUrl: `${origin}/brand/clawql-mark.png`,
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
          "Discover operationIds via search, then execute OpenAPI operations through the Ontologiql Agentic Gateway with audit and policy enforcement.",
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

function getMcpServerCard(origin, version) {
  const cardName =
    envString("MCP_SERVER_CARD_NAME") ??
    "io.github.danielsmithdevelopment/clawql-mcp";
  const remoteUrl =
    envString("NEXT_PUBLIC_MCP_STREAMABLE_HTTP_URL") ??
    envString("MCP_SERVER_CARD_STREAMABLE_HTTP_URL") ??
    envString("PUBLIC_MCP_STREAMABLE_HTTP_URL");
  const description =
    envString("CLAWQL_PACKAGE_DESCRIPTION") ??
    "MCP server: search + execute any OpenAPI 3 API with an internal GraphQL optimization layer";

  const card = {
    $schema:
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: cardName,
    version,
    description,
    title: envString("MCP_SERVER_CARD_TITLE") ?? "Ontologiql",
    websiteUrl: envString("MCP_SERVER_CARD_WEBSITE_URL") ?? origin,
    repository: {
      type: "git",
      url: "https://github.com/danielsmithdevelopment/ClawQL.git",
    },
    serverInfo: {
      name: "clawql-mcp",
      version,
    },
    capabilities: {
      tools: { listChanged: true },
      resources: {},
      prompts: {},
    },
  };

  if (remoteUrl) {
    card.remotes = [
      {
        type: "streamable-http",
        url: remoteUrl,
        supportedProtocolVersions: [
          "2025-03-12",
          "2025-06-18",
          "2025-11-25",
          "2026-07-28",
        ],
      },
    ];
  }

  return card;
}

function getOAuthProtectedResourceMetadata(origin) {
  return {
    resource: origin,
    authorization_servers: [
      envString("OAUTH_PR_AUTHORIZATION_SERVERS")?.split(",")[0]?.trim() ||
        origin,
    ].filter(Boolean),
    scopes_supported: (
      envString("OAUTH_PR_SCOPES_SUPPORTED")?.split(",") ?? [
        "openid",
        "email",
        "profile",
        "mcp.tools",
        "api.read",
      ]
    )
      .map((s) => s.trim())
      .filter(Boolean),
    bearer_methods_supported: ["header"],
    resource_name: envString("OAUTH_PR_RESOURCE_NAME") ?? "Ontologiql",
    resource_documentation:
      envString("OAUTH_PR_RESOURCE_DOCUMENTATION") ??
      `${origin}/spec-configuration`,
  };
}

function x402Defaults() {
  return {
    network: envString("DOCS_X402_NETWORK") ?? "eip155:84532",
    asset:
      envString("DOCS_X402_ASSET") ??
      "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    payTo:
      envString("DOCS_X402_PAY_TO") ??
      "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    amount: envString("DOCS_X402_PROBE_AMOUNT") ?? "1000",
  };
}

function getCommerceOpenApi(origin) {
  const x402 = x402Defaults();
  const paymentInfo = {
    offers: [
      {
        intent: "charge",
        method: "x402",
        amount: x402.amount,
        currency: x402.asset,
        description:
          "Low-cost x402 gateway probe priced at $0.001 USDC on Base Sepolia.",
      },
      {
        intent: "charge",
        method: "stripe",
        amount: null,
        currency: "usd",
        description: "Stripe subscription or metered billing for Ontologiql plans.",
      },
    ],
    authMode: "paid",
    protocols: [
      {
        x402: {
          scheme: "exact",
          network: x402.network,
          asset: x402.asset,
          payTo: x402.payTo,
        },
      },
      { mpp: { method: "stripe", intent: "charge" } },
    ],
    price: {
      mode: "fixed",
      currency: "USD",
      amount: "0.001",
      min: "0.001",
      max: "0.001",
    },
    network: x402.network,
    asset: x402.asset,
    payTo: x402.payTo,
    retryHeader: "PAYMENT-SIGNATURE",
    recommendedClient: "@x402/fetch",
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Ontologiql Commerce Discovery API",
      version: "1.0.0",
      description:
        "MPP discovery surface for docs.ontologiql.com. Native settlement rails on self-hosted Ontologiql (built on ClawQL) are Stripe, x402, and MPP; ACP checkout stubs are discovery-only. GET /api/v1 is a Pages Function that returns HTTP 402.",
      "x-commerce": true,
      "x-guidance":
        "Commerce discovery API for agent scanners. Runtime 402 challenges on /api/v1 are authoritative. docs.ontologiql.com does not settle payments.",
    },
    servers: [{ url: origin }],
    "x-service-info": {
      categories: ["developer-tools", "ai", "payments"],
      docs: {
        homepage: origin,
        apiReference: `${origin}/tools`,
        llms: `${origin}/llms.txt`,
      },
    },
    paths: {
      "/api/v1": {
        get: {
          operationId: "commerceProbe",
          summary: "MPP/x402 commerce discovery probe",
          description:
            "Returns HTTP 402 with MPP Payment challenge and x402 v2 PAYMENT-REQUIRED.",
          "x-payment-info": paymentInfo,
          responses: {
            "200": { description: "Successful response" },
            "402": { description: "Payment Required" },
          },
        },
      },
      "/api/commerce/checkout": {
        post: {
          operationId: "createCheckout",
          summary: "Create agentic checkout session (stub)",
          description:
            "ACP-aligned checkout discovery stub. Live ACP checkout is planned; configure Stripe/x402/MPP settlement on self-hosted Ontologiql today. This path is not implemented on the static Pages deploy.",
          "x-payment-info": {
            ...paymentInfo,
            offers: [
              {
                intent: "charge",
                method: "x402",
                amount: x402.amount,
                currency: x402.asset,
                description:
                  "Agentic checkout advertising for Ontologiql plans via x402 or Stripe.",
              },
              paymentInfo.offers[1],
            ],
          },
          responses: {
            "402": { description: "Payment Required" },
            "200": { description: "Checkout session created" },
          },
        },
      },
    },
    "x-clawql-commerce": {
      documentation: `${origin}/payments/clawql-payments`,
      nativeRails: ["stripe", "x402", "mpp"],
      plannedProtocols: ["ap2", "acp"],
      paymentsDiscovery: `${origin}/.well-known/payments.json`,
      acp: `${origin}/.well-known/acp.json`,
      mpp: `${origin}/openapi.json`,
    },
  };
}

function getPaymentsWellKnown(origin) {
  const x402 = x402Defaults();
  return {
    version: "1",
    server_name: "Ontologiql Docs Commerce Discovery",
    documentation: `${origin}/payments/clawql-payments`,
    payment_methods: [
      {
        type: "x402",
        enabled: true,
        x402_version: 2,
        scheme: "exact",
        network: x402.network,
        asset: "USDC",
        asset_contract: x402.asset,
        pay_to: x402.payTo,
        resources: [
          {
            kind: "http",
            id: "/api/v1",
            description:
              "x402 v2 commerce discovery probe (Pages Function returns 402)",
          },
          {
            kind: "mcp_tool",
            id: "execute",
            description: "Self-hosted Ontologiql MCP execute (configure gates)",
          },
        ],
        facilitator: "https://x402.org/facilitator",
        note: "Discovery document for docs.ontologiql.com. Live x402 gates are served dynamically on self-hosted Ontologiql deployments.",
      },
      {
        type: "stripe",
        enabled: true,
        billing: "subscription",
        plans: ["free", "pro", "team", "enterprise"],
        documentation: `${origin}/payments/clawql-payments`,
      },
      {
        type: "mpp",
        enabled: true,
        description:
          "Machine Payments Protocol — session micropayments with dual x402 + MPP challenges on self-hosted Ontologiql when CLAWQL_MPP_ENABLED=1.",
        documentation: `${origin}/payments/clawql-payments`,
        openapi: `${origin}/openapi.json`,
      },
    ],
    default: "x402",
    native_rails: ["stripe", "x402", "mpp", "ap2", "acp", "paypal", "adyen"],
    planned_protocols: ["ucp"],
    ap2_extension: AP2_EXTENSION_URI,
    note: "docs.ontologiql.com discovery only. Live AP2/ACP/PayPal/Adyen adapters run on self-hosted clawql-payments when CLAWQL_AP2_ENABLED / CLAWQL_ACP_ENABLED / CLAWQL_PAYPAL_ENABLED / CLAWQL_ADYEN_ENABLED (or credentials) are set. UCP profile is not published on the Astro/Pages deploy (advertised missing /mcp).",
    issue: "https://github.com/danielsmithdevelopment/ClawQL/issues/88",
  };
}

function getAuthMdContent(origin) {
  return `# auth.md

You are an agent. **Ontologiql** (built on ClawQL) supports agentic registration for MCP and API access. Follow these steps in order.

**Resource server:** \`${origin}/\`  
**Authorization server:** configured identity provider (see protected-resource metadata). docs.ontologiql.com publishes \`/.well-known/oauth-protected-resource\` only — it does **not** claim to be Google's authorization server.

## Step 1 — Discover

### 1a. Protected Resource Metadata

\`\`\`http
GET /.well-known/oauth-protected-resource
\`\`\`

Returns RFC 9728 metadata: \`resource\`, \`authorization_servers\`, \`scopes_supported\`, and \`resource_documentation\`.

## Step 2 — Obtain a token

Use your organization's identity provider / Ontologiql deployment registration flow. Agent identity endpoints (\`/agent/identity\`, claim, notify) are **not** hosted on this static docs site — they belong on a self-hosted or managed Ontologiql gateway.

## Step 3 — Call Ontologiql

Send \`Authorization: Bearer <access_token>\` to the MCP Streamable HTTP endpoint or protected API routes on your gateway.

- MCP server card: \`${origin}/.well-known/mcp/server-card.json\`
- Agent card (A2A): \`${origin}/.well-known/agent-card.json\`
- Commerce OpenAPI: \`${origin}/openapi.json\`
- Payments discovery: \`${origin}/.well-known/payments.json\`
- x402 probe: \`GET ${origin}/api/v1\` returns HTTP 402 with \`PAYMENT-REQUIRED\`

## Commerce

Ontologiql's **native** agentic payment rails on self-hosted deployments are **Stripe**, **x402**, and **MPP** (WORM-audited). This docs site publishes discovery stubs for **ACP** and **AP2** (planned adapters).

- Native rails guide: [Ontologiql payments](${origin}/payments/clawql-payments)
- Payments discovery: \`${origin}/.well-known/payments.json\`
- ACP discovery (stub): \`${origin}/.well-known/acp.json\`

## Related docs

- [Authentication (human guide)](${origin}/auth) — inbound vs outbound OAuth, EMA / ID-JAG
- [Agent setup](${origin}/agent-setup)
- [MCP tools](${origin}/tools)
- [Spec configuration](${origin}/spec-configuration)
`;
}

function writeJson(absPath, value) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeText(absPath, body) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, body.endsWith("\n") ? body : `${body}\n`, "utf8");
}

function removeIfExists(absPath) {
  if (fs.existsSync(absPath)) {
    fs.rmSync(absPath, { recursive: true, force: true });
    console.log(`[well-known] Removed stale ${path.relative(publicDir, absPath)}`);
  }
}

function ensureAgentMarkdown() {
  const dest = path.join(publicDir, "agent-markdown.json");
  if (fs.existsSync(dest)) {
    console.log(
      "[well-known] Using existing public/agent-markdown.json (from generate-agent-markdown)",
    );
    return;
  }
  throw new Error(
    "generate-well-known: missing public/agent-markdown.json — run `node scripts/generate-agent-markdown.mjs` (docs-astro prebuild order; content lives under src/content/docs)",
  );
}

function copySkillMd() {
  const dest = path.join(publicDir, "skill.md");
  const src = path.join(__dirname, "assets/skill.md");
  if (!fs.existsSync(src)) {
    throw new Error(`generate-well-known: missing ${src}`);
  }
  fs.copyFileSync(src, dest);
  console.log("[well-known] Copied skill.md from scripts/assets/skill.md");
}

function writeLinkHeaderModule() {
  const lines = linkHeaderTemplateLines();
  const targetsLit = LINK_RELATIVE_TARGETS.map((t) => `  "${t}",`).join("\n");
  const body = `/**
 * Canonical Link header for docs.ontologiql.com agent discovery.
 * Generated by scripts/generate-well-known.mjs — do not edit by hand.
 */
export function linkHeader(origin: string): string {
  return [
${lines.map((l) => `    \`${l}\``).join(",\n")},
  ].join(", ");
}

/** Relative Link targets that must exist under dist/ (CI resolves these). */
export const LINK_RELATIVE_TARGETS = [
${targetsLit}
] as const;
`;
  writeText(path.join(functionsDir, "link-header.ts"), body);
  console.log("[well-known] Wrote functions/link-header.ts");
}

function writeHeadersFile(origin) {
  const link = linkHeaderConcrete(origin).join(", ");
  // Host-specific rule: static assets that bypass Functions still get noindex on
  // the public pages.dev hostname (proxy + Functions already noindex Function paths).
  const body = `/*
  Cache-Control: public, max-age=0, must-revalidate, s-maxage=300, stale-while-revalidate=86400
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Link: ${link}
  Vary: Accept

https://:project.pages.dev/*
  X-Robots-Tag: noindex, nofollow

/_astro/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable

# Agent discovery (static cutover of Next App Router handlers).
# api-catalog has no file extension — without this, nosniff serves octet-stream.
# Bang Cache-Control clears the /* rule so values are not comma-merged.
/.well-known/api-catalog
  ! Cache-Control
  Content-Type: application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"
  Link: </.well-known/api-catalog>; rel="api-catalog"
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/agent-card.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/acp.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/agent-skills/index.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/mcp/server-card.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/oauth-protected-resource
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/.well-known/payments.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/openapi.json
  ! Cache-Control
  Content-Type: application/openapi+json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/auth.md
  ! Cache-Control
  Content-Type: text/markdown; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/AGENTS.md
  ! Cache-Control
  Content-Type: text/markdown; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/skill.md
  ! Cache-Control
  Content-Type: text/markdown; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/llms.txt
  ! Cache-Control
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/llms-full.txt
  ! Cache-Control
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/agent-markdown.json
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/api/health
  ! Cache-Control
  Content-Type: application/json; charset=utf-8
  Cache-Control: no-store

/sitemap.xml
  ! Cache-Control
  Content-Type: application/xml; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400

/sitemap-index.xml
  ! Cache-Control
  Content-Type: application/xml; charset=utf-8
  Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400
`;
  writeText(path.join(publicDir, "_headers"), body);
  console.log("[well-known] Wrote public/_headers (includes Link)");
}

function main() {
  const origin = siteOrigin();
  const version = packageVersion();

  // Drop Worker leftovers that fail issuer checks or advertise missing services.
  removeIfExists(path.join(wellKnown, "oauth-authorization-server"));
  removeIfExists(path.join(wellKnown, "openid-configuration"));
  removeIfExists(path.join(wellKnown, "ucp"));

  // Prefer index already written by scripts/generate-agent-skills-index.mjs.
  const skillsIndexPublic = path.join(wellKnown, "agent-skills", "index.json");
  const skillsIndexGenerated = path.join(
    appRoot,
    "src/generated/agent-skills-index.json",
  );
  if (fs.existsSync(skillsIndexPublic)) {
    console.log(
      "[well-known] Using existing public/.well-known/agent-skills/index.json",
    );
  } else if (fs.existsSync(skillsIndexGenerated)) {
    fs.mkdirSync(path.join(wellKnown, "agent-skills"), { recursive: true });
    fs.copyFileSync(skillsIndexGenerated, skillsIndexPublic);
    console.log(
      "[well-known] Copied agent-skills/index.json from src/generated",
    );
  } else {
    writeJson(skillsIndexPublic, {
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: [],
    });
    console.log("[well-known] Wrote empty agent-skills/index.json shell");
  }

  writeJson(path.join(wellKnown, "agent-card.json"), getAgentCard(origin, version));
  console.log("[well-known] Wrote public/.well-known/agent-card.json");

  writeJson(path.join(wellKnown, "acp.json"), getAcpDiscovery(origin));
  console.log("[well-known] Wrote public/.well-known/acp.json");

  writeJson(path.join(wellKnown, "api-catalog"), getApiCatalogLinkset(origin));
  console.log("[well-known] Wrote public/.well-known/api-catalog");

  writeJson(
    path.join(wellKnown, "mcp", "server-card.json"),
    getMcpServerCard(origin, version),
  );
  console.log("[well-known] Wrote public/.well-known/mcp/server-card.json");

  writeJson(
    path.join(wellKnown, "oauth-protected-resource"),
    getOAuthProtectedResourceMetadata(origin),
  );
  console.log("[well-known] Wrote public/.well-known/oauth-protected-resource");

  writeJson(path.join(wellKnown, "payments.json"), getPaymentsWellKnown(origin));
  console.log("[well-known] Wrote public/.well-known/payments.json");

  writeJson(path.join(publicDir, "openapi.json"), getCommerceOpenApi(origin));
  console.log("[well-known] Wrote public/openapi.json");

  writeText(path.join(publicDir, "auth.md"), getAuthMdContent(origin));
  console.log("[well-known] Wrote public/auth.md");

  writeJson(path.join(publicDir, "api", "health"), {
    status: "ok",
    service: "docs.ontologiql.com",
    note: "Static docs-site availability probe — not a health check of the Ontologiql gateway or MCP process.",
  });
  console.log("[well-known] Wrote public/api/health");

  ensureAgentMarkdown();
  copySkillMd();
  writeLinkHeaderModule();
  writeHeadersFile(origin);

  // Export targets for CI without importing TS.
  writeJson(path.join(publicDir, ".well-known", "link-targets.json"), {
    relative: LINK_RELATIVE_TARGETS,
  });
  console.log("[well-known] Wrote public/.well-known/link-targets.json");
}

main();

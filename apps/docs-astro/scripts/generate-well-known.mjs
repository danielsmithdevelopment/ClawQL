/**
 * Static agent-discovery documents for Astro cutover (D2).
 * Next still serves many of these via App Router; Astro must ship them as static
 * files under public/ (plus Pages Functions for Accept: text/markdown) or agent
 * discovery breaks on DNS flip.
 *
 * Run from apps/docs-astro/: node scripts/generate-well-known.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "../..");
const publicDir = path.join(appRoot, "public");
const wellKnown = path.join(publicDir, ".well-known");

const AP2_EXTENSION_URI =
  "https://github.com/google-agentic-commerce/ap2/tree/v0.1";

const GOOGLE_OIDC_BASE = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  device_authorization_endpoint: "https://oauth2.googleapis.com/device/code",
  token_endpoint: "https://oauth2.googleapis.com/token",
  userinfo_endpoint: "https://openidconnect.googleapis.com/v1/userinfo",
  revocation_endpoint: "https://oauth2.googleapis.com/revoke",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  response_types_supported: [
    "code",
    "token",
    "id_token",
    "code token",
    "code id_token",
    "token id_token",
    "code token id_token",
    "none",
  ],
  response_modes_supported: ["query", "fragment", "form_post"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
  scopes_supported: ["openid", "email", "profile"],
  token_endpoint_auth_methods_supported: [
    "client_secret_post",
    "client_secret_basic",
  ],
  claims_supported: [
    "aud",
    "email",
    "email_verified",
    "exp",
    "family_name",
    "given_name",
    "iat",
    "iss",
    "name",
    "picture",
    "sub",
  ],
  code_challenge_methods_supported: ["plain", "S256"],
  grant_types_supported: [
    "authorization_code",
    "refresh_token",
    "urn:ietf:params:oauth:grant-type:device_code",
    "urn:ietf:params:oauth:grant-type:jwt-bearer",
  ],
  authorization_response_iss_parameter_supported: true,
};

function siteOrigin() {
  const raw =
    process.env.PUBLIC_SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    "https://docs.clawql.com";
  return raw.replace(/\/$/, "");
}

function envString(key) {
  const v = process.env[key];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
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
    title: envString("MCP_SERVER_CARD_TITLE") ?? "ClawQL",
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

function getOpenIdConfiguration() {
  const doc = { ...GOOGLE_OIDC_BASE };
  const issuer = envString("OIDC_DISCOVERY_ISSUER");
  const authorization = envString("OIDC_DISCOVERY_AUTHORIZATION_ENDPOINT");
  const token = envString("OIDC_DISCOVERY_TOKEN_ENDPOINT");
  const jwks = envString("OIDC_DISCOVERY_JWKS_URI");
  const userinfo = envString("OIDC_DISCOVERY_USERINFO_ENDPOINT");
  const revocation = envString("OIDC_DISCOVERY_REVOCATION_ENDPOINT");
  if (issuer) doc.issuer = issuer;
  if (authorization) doc.authorization_endpoint = authorization;
  if (token) doc.token_endpoint = token;
  if (jwks) doc.jwks_uri = jwks;
  if (userinfo) doc.userinfo_endpoint = userinfo;
  if (revocation) doc.revocation_endpoint = revocation;
  return doc;
}

function getOAuthAuthorizationServerMetadata(origin) {
  const oidc = getOpenIdConfiguration();
  const grantTypes = [
    ...(oidc.grant_types_supported ?? []),
    "urn:workos:agent-auth:grant-type:claim",
  ].filter((g) => g !== "urn:ietf:params:oauth:grant-type:device_code");
  const authBase = envString("AGENT_AUTH_BASE_URL") ?? origin;
  const authOrigin = authBase.replace(/\/$/, "");

  return {
    issuer: oidc.issuer,
    authorization_endpoint: oidc.authorization_endpoint,
    token_endpoint: oidc.token_endpoint,
    jwks_uri: oidc.jwks_uri,
    revocation_endpoint: oidc.revocation_endpoint,
    scopes_supported: oidc.scopes_supported,
    response_types_supported: oidc.response_types_supported,
    grant_types_supported: grantTypes,
    token_endpoint_auth_methods_supported:
      oidc.token_endpoint_auth_methods_supported,
    code_challenge_methods_supported: oidc.code_challenge_methods_supported,
    agent_auth: {
      skill: `${origin}/auth.md`,
      identity_endpoint: `${authOrigin}/agent/identity`,
      claim_endpoint: `${authOrigin}/agent/identity/claim`,
      events_endpoint: `${authOrigin}/agent/event/notify`,
      identity_types_supported: [
        "anonymous",
        "identity_assertion",
        "service_auth",
      ],
      identity_assertion: {
        assertion_types_supported: ["urn:ietf:params:oauth:token-type:id-jag"],
      },
      events_supported: [
        "https://schemas.workos.com/events/agent/auth/identity/assertion/revoked",
      ],
    },
  };
}

function getOAuthProtectedResourceMetadata(origin) {
  const oidc = getOpenIdConfiguration();
  const issuer = String(oidc.issuer ?? "https://accounts.google.com");
  const authServersRaw = envString("OAUTH_PR_AUTHORIZATION_SERVERS");
  const scopesRaw = envString("OAUTH_PR_SCOPES_SUPPORTED");
  const authorization_servers = authServersRaw
    ? authServersRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [issuer];
  const scopes_supported = scopesRaw
    ? scopesRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : (oidc.scopes_supported ?? []);

  return {
    resource: origin,
    authorization_servers,
    scopes_supported,
    bearer_methods_supported: ["header"],
    resource_name: envString("OAUTH_PR_RESOURCE_NAME") ?? "ClawQL",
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
        description: "Stripe subscription or metered billing for ClawQL plans.",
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
      title: "ClawQL Commerce Discovery API",
      version: "1.0.0",
      description:
        "MPP discovery surface for docs.clawql.com. Native settlement rails on self-hosted ClawQL are Stripe, x402, and MPP; ACP/UCP checkout stubs are discovery-only.",
      "x-commerce": true,
      "x-guidance":
        "Commerce discovery API for agent scanners. Runtime 402 challenges on /api/v1 are authoritative. Docs.clawql.com does not settle payments.",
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
            "ACP/UCP-aligned checkout discovery stub. Live ACP checkout is planned; configure Stripe/x402/MPP settlement on self-hosted ClawQL today.",
          "x-payment-info": {
            ...paymentInfo,
            offers: [
              {
                intent: "charge",
                method: "x402",
                amount: x402.amount,
                currency: x402.asset,
                description:
                  "Agentic checkout advertising for ClawQL plans via x402 or Stripe.",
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
      ucp: `${origin}/.well-known/ucp`,
      acp: `${origin}/.well-known/acp.json`,
      mpp: `${origin}/openapi.json`,
    },
  };
}

function getPaymentsWellKnown(origin) {
  const x402 = x402Defaults();
  return {
    version: "1",
    server_name: "ClawQL Docs Commerce Discovery",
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
            description: "x402 v2 commerce discovery probe",
          },
          {
            kind: "mcp_tool",
            id: "execute",
            description: "Self-hosted ClawQL MCP execute (configure gates)",
          },
        ],
        facilitator: "https://x402.org/facilitator",
        note: "Discovery document for docs.clawql.com. Live x402 gates are served dynamically on self-hosted ClawQL deployments.",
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
          "Machine Payments Protocol — session micropayments with dual x402 + MPP challenges on self-hosted ClawQL when CLAWQL_MPP_ENABLED=1.",
        documentation: `${origin}/payments/clawql-payments`,
        openapi: `${origin}/openapi.json`,
      },
    ],
    default: "x402",
    native_rails: ["stripe", "x402", "mpp", "ap2", "acp", "paypal", "adyen"],
    planned_protocols: ["ucp"],
    ap2_extension: AP2_EXTENSION_URI,
    note: "Docs.clawql.com discovery only. Live AP2/ACP/PayPal/Adyen adapters run on self-hosted clawql-payments when CLAWQL_AP2_ENABLED / CLAWQL_ACP_ENABLED / CLAWQL_PAYPAL_ENABLED / CLAWQL_ADYEN_ENABLED (or credentials) are set.",
    issue: "https://github.com/danielsmithdevelopment/ClawQL/issues/88",
  };
}

function getUcpProfile(origin) {
  return {
    ucp: {
      version: "2026-04-08",
      spec: "https://ucp.dev/2026-04-08/specification/overview",
      services: {
        "dev.ucp.shopping": [
          {
            version: "2026-04-08",
            spec: "https://ucp.dev/2026-04-08/specification/overview",
            transport: "rest",
            endpoint: origin,
            schema:
              "https://ucp.dev/2026-04-08/services/shopping/rest.openapi.json",
          },
          {
            version: "2026-04-08",
            spec: "https://ucp.dev/2026-04-08/specification/overview",
            transport: "mcp",
            endpoint: `${origin}/mcp`,
            schema:
              "https://ucp.dev/2026-04-08/services/shopping/mcp.openrpc.json",
          },
          {
            version: "2026-04-08",
            spec: "https://ucp.dev/2026-04-08/specification/overview",
            transport: "a2a",
            endpoint: `${origin}/.well-known/agent-card.json`,
          },
        ],
      },
      capabilities: {
        "dev.ucp.shopping.checkout": [
          {
            version: "2026-04-08",
            spec: "https://ucp.dev/2026-04-08/specification/checkout",
            schema: "https://ucp.dev/2026-04-08/schemas/shopping/checkout.json",
          },
        ],
      },
      endpoints: {
        rest: origin,
        mcp: `${origin}/mcp`,
        agentCard: `${origin}/.well-known/agent-card.json`,
      },
    },
  };
}

function getAuthMdContent(origin) {
  return `# auth.md

You are an agent. **ClawQL** supports agentic registration for MCP and API access. Follow these steps in order.

**Resource server:** \`${origin}/\`  
**Authorization server:** \`${origin}/\` (discovery metadata; production tokens may be issued by your configured identity provider)

## Step 1 — Discover

### 1a. Protected Resource Metadata

\`\`\`http
GET /.well-known/oauth-protected-resource
\`\`\`

Returns RFC 9728 metadata: \`resource\`, \`authorization_servers\`, \`scopes_supported\`, and \`resource_documentation\`.

### 1b. Authorization Server metadata

\`\`\`http
GET /.well-known/oauth-authorization-server
\`\`\`

Includes standard OAuth 2.0 fields plus an \`agent_auth\` block with registration endpoints:

- \`agent_auth.skill\` — this document (\`${origin}/auth.md\`)
- \`agent_auth.identity_endpoint\` — \`POST ${origin}/agent/identity\`
- \`agent_auth.claim_endpoint\` — \`POST ${origin}/agent/identity/claim\`
- \`agent_auth.events_endpoint\` — \`POST ${origin}/agent/event/notify\`

## Step 2 — Pick a method

1. **identity_assertion + id-jag** — when your identity provider can mint an ID-JAG audience-bound to \`${origin}/\`.
2. **service_auth** — when you have the user's email; claim ceremony required.
3. **anonymous** — register without a user identity; optional claim later.

Check \`agent_auth.identity_types_supported\` in the authorization server metadata.

## Step 3 — Register

\`\`\`http
POST /agent/identity
Content-Type: application/json

{
  "type": "anonymous",
  "scopes": ["mcp.tools", "api.read"]
}
\`\`\`

For \`identity_assertion\`, POST an ID-JAG instead. For \`service_auth\`, include \`email\`.

## Step 4 — Claim (if required)

For \`anonymous\` or \`service_auth\` flows, complete the claim ceremony:

\`\`\`http
POST /agent/identity/claim
\`\`\`

Poll \`GET /agent/identity/claim/view\` until the user confirms.

## Step 5 — Exchange for access token

\`\`\`http
POST /.well-known/oauth-authorization-server/token
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<identity_assertion>
\`\`\`

## Step 6 — Call ClawQL

Send \`Authorization: Bearer <access_token>\` to the MCP Streamable HTTP endpoint or protected API routes.

- MCP server card: \`${origin}/.well-known/mcp/server-card.json\`
- Agent card (A2A): \`${origin}/.well-known/agent-card.json\`
- Commerce OpenAPI: \`${origin}/openapi.json\`
- Payments discovery: \`${origin}/.well-known/payments.json\`

## Commerce

ClawQL's **native** agentic payment rails on self-hosted deployments are **Stripe**, **x402**, and **MPP** (WORM-audited). Docs.clawql.com also publishes discovery stubs for **UCP**, **ACP**, and **AP2** (planned adapters):

- Native rails guide: [ClawQL payments](${origin}/payments/clawql-payments)
- x402 probe: \`GET ${origin}/api/v1\` returns HTTP 402 with \`PAYMENT-REQUIRED\` (v2)
- MPP OpenAPI: \`${origin}/openapi.json\`
- Payments discovery: \`${origin}/.well-known/payments.json\`
- UCP profile (stub): \`${origin}/.well-known/ucp\`
- ACP discovery (stub): \`${origin}/.well-known/acp.json\`
- AP2 extension URI on the agent card (planned mandates)

Live payment settlement requires a self-hosted ClawQL deployment with \`clawql-payments\` configured.

## Revocation

Revoke tokens at the \`revocation_endpoint\` from authorization server metadata (RFC 7009).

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

function copyAgentMarkdown() {
  const src = path.join(repoRoot, "apps/docs/public/agent-markdown.json");
  const dest = path.join(publicDir, "agent-markdown.json");
  if (!fs.existsSync(src)) {
    throw new Error(
      `generate-well-known: missing ${src} (Next prebuild / committed map required for Accept: text/markdown)`,
    );
  }
  fs.copyFileSync(src, dest);
  console.log("[well-known] Copied agent-markdown.json from apps/docs/public");
}

function main() {
  const origin = siteOrigin();
  const version = packageVersion();

  // Prefer skills index from the dual-write generator when present; else empty shell.
  const skillsIndexSrc = path.join(
    repoRoot,
    "apps/docs/src/generated/agent-skills-index.json",
  );
  if (fs.existsSync(skillsIndexSrc)) {
    fs.mkdirSync(path.join(wellKnown, "agent-skills"), { recursive: true });
    fs.copyFileSync(
      skillsIndexSrc,
      path.join(wellKnown, "agent-skills", "index.json"),
    );
    console.log(
      "[well-known] Copied agent-skills/index.json from Next generated index",
    );
  } else {
    writeJson(path.join(wellKnown, "agent-skills", "index.json"), {
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: [],
    });
    console.log("[well-known] Wrote empty agent-skills/index.json shell");
  }

  writeJson(path.join(wellKnown, "agent-card.json"), getAgentCard(origin, version));
  console.log("[well-known] Wrote public/.well-known/agent-card.json");

  writeJson(path.join(wellKnown, "acp.json"), getAcpDiscovery(origin));
  console.log("[well-known] Wrote public/.well-known/acp.json");

  // RFC 9727 path has no .json suffix.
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

  writeJson(
    path.join(wellKnown, "oauth-authorization-server"),
    getOAuthAuthorizationServerMetadata(origin),
  );
  console.log(
    "[well-known] Wrote public/.well-known/oauth-authorization-server",
  );

  writeJson(
    path.join(wellKnown, "openid-configuration"),
    getOpenIdConfiguration(),
  );
  console.log("[well-known] Wrote public/.well-known/openid-configuration");

  writeJson(path.join(wellKnown, "payments.json"), getPaymentsWellKnown(origin));
  console.log("[well-known] Wrote public/.well-known/payments.json");

  writeJson(path.join(wellKnown, "ucp"), getUcpProfile(origin));
  console.log("[well-known] Wrote public/.well-known/ucp");

  writeJson(path.join(publicDir, "openapi.json"), getCommerceOpenApi(origin));
  console.log("[well-known] Wrote public/openapi.json");

  writeText(path.join(publicDir, "auth.md"), getAuthMdContent(origin));
  console.log("[well-known] Wrote public/auth.md");

  writeJson(path.join(publicDir, "api", "health"), { status: "ok" });
  console.log("[well-known] Wrote public/api/health");

  copyAgentMarkdown();
}

main();

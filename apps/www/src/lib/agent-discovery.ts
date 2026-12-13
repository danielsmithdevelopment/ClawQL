/**
 * Agent-readiness discovery documents for clawql.com (isitagentready.com checks).
 */

import { site } from '@/lib/site'
import { getSiteOriginString } from '@/lib/site-url'

const SERVER_CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json'

const AGENT_SKILLS_SCHEMA = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json'

const GOOGLE_OIDC_BASE: Record<string, unknown> = {
  issuer: 'https://accounts.google.com',
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  device_authorization_endpoint: 'https://oauth2.googleapis.com/device/code',
  token_endpoint: 'https://oauth2.googleapis.com/token',
  userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
  revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
  jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
  response_types_supported: [
    'code',
    'token',
    'id_token',
    'code token',
    'code id_token',
    'token id_token',
    'code token id_token',
    'none',
  ],
  response_modes_supported: ['query', 'fragment', 'form_post'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'],
  scopes_supported: ['openid', 'email', 'profile'],
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
  claims_supported: [
    'aud',
    'email',
    'email_verified',
    'exp',
    'family_name',
    'given_name',
    'iat',
    'iss',
    'name',
    'picture',
    'sub',
  ],
  code_challenge_methods_supported: ['plain', 'S256'],
  grant_types_supported: [
    'authorization_code',
    'refresh_token',
    'urn:ietf:params:oauth:grant-type:device_code',
    'urn:ietf:params:oauth:grant-type:jwt-bearer',
  ],
  authorization_response_iss_parameter_supported: true,
}

export const CONTENT_SIGNAL = 'Content-Signal: ai-train=no, search=yes, ai-input=no'

const ROBOTS_RULES: Array<{
  userAgent: string | string[]
  allow?: string | string[]
}> = [
  { userAgent: '*', allow: '/' },
  { userAgent: 'GPTBot', allow: '/' },
  { userAgent: 'ChatGPT-User', allow: '/' },
  { userAgent: 'Google-Extended', allow: '/' },
  { userAgent: 'ClaudeBot', allow: '/' },
  { userAgent: 'Claude-Web', allow: '/' },
  { userAgent: 'anthropic-ai', allow: '/' },
  { userAgent: 'PerplexityBot', allow: '/' },
  { userAgent: 'Applebot-Extended', allow: '/' },
]

function resolveArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

export function buildRobotsTxt(origin = getSiteOriginString()): string {
  const sitemap = `${origin}/sitemap.xml`
  let content = ''

  for (const rule of ROBOTS_RULES) {
    for (const agent of resolveArray(rule.userAgent)) {
      content += `User-Agent: ${agent}\n`
    }
    content += `${CONTENT_SIGNAL}\n`
    for (const item of resolveArray(rule.allow)) {
      content += `Allow: ${item}\n`
    }
    content += '\n'
  }

  content += `Sitemap: ${sitemap}\n`
  return content
}

export function getApiCatalogLinkset(origin = getSiteOriginString()): {
  linkset: Array<Record<string, unknown>>
} {
  const docs = site.urls.docs.replace(/\/$/, '')

  return {
    linkset: [
      {
        anchor: `${origin}/`,
        'service-desc': [
          {
            href: `${docs}/.well-known/mcp/server-card.json`,
            type: 'application/json',
          },
        ],
        'service-doc': [
          { href: docs, type: 'text/html' },
          { href: `${docs}/getting-started`, type: 'text/html' },
        ],
        status: [{ href: `${docs}/api/health`, type: 'application/json' }],
        describedby: [{ href: `${origin}/auth.md`, type: 'text/markdown' }],
      },
    ],
  }
}

/**
 * Public Streamable HTTP MCP URL for server-card remotes.
 * Only set when a live gateway is reachable — do not default to docs.clawql.com/mcp
 * (docs Worker is documentation, not the product MCP binary; was 404).
 */
function publicMcpStreamableHttpUrl(): string | undefined {
  const fromEnv =
    (typeof process !== 'undefined' &&
      (process.env.NEXT_PUBLIC_MCP_STREAMABLE_HTTP_URL?.trim() ||
        process.env.MCP_SERVER_CARD_STREAMABLE_HTTP_URL?.trim())) ||
    undefined
  return fromEnv || undefined
}

export function getMcpServerCard(origin = getSiteOriginString()): Record<string, unknown> {
  const remoteUrl = publicMcpStreamableHttpUrl()

  const card: Record<string, unknown> = {
    $schema: SERVER_CARD_SCHEMA,
    name: 'io.github.danielsmithdevelopment/clawql-mcp',
    version: '8.0.0',
    description:
      'Agentic Gateway / Protocol Fabric MCP server — search, execute, skills, vault memory, and optional automation/IDP over an empty-by-default provider catalog. Run locally with npx -p clawql-mcp clawql-mcp-http (Streamable HTTP at /mcp).',
    title: 'ClawQL',
    websiteUrl: origin,
    repository: {
      type: 'git',
      url: 'https://github.com/danielsmithdevelopment/ClawQL.git',
    },
    serverInfo: {
      name: 'clawql-mcp',
      version: '8.0.0',
    },
    capabilities: {
      tools: { listChanged: true },
      resources: {},
      prompts: {},
    },
  }

  if (remoteUrl) {
    card.remotes = [
      {
        type: 'streamable-http',
        url: remoteUrl,
        supportedProtocolVersions: ['2025-03-12', '2025-06-18', '2025-11-25', '2026-07-28'],
      },
    ]
  }

  return card
}

export function getOpenIdConfiguration(): Record<string, unknown> {
  return { ...GOOGLE_OIDC_BASE }
}

export function getOAuthAuthorizationServerMetadata(): Record<string, unknown> {
  const oidc = getOpenIdConfiguration()
  const grantTypes = Array.isArray(oidc.grant_types_supported)
    ? (oidc.grant_types_supported as string[]).filter((g) => g !== 'urn:ietf:params:oauth:grant-type:device_code')
    : oidc.grant_types_supported
  // Omit Google device_authorization_endpoint until ClawQL MCP AS ships RFC 8628.
  return {
    issuer: oidc.issuer,
    authorization_endpoint: oidc.authorization_endpoint,
    token_endpoint: oidc.token_endpoint,
    jwks_uri: oidc.jwks_uri,
    revocation_endpoint: oidc.revocation_endpoint,
    scopes_supported: oidc.scopes_supported,
    response_types_supported: oidc.response_types_supported,
    grant_types_supported: grantTypes,
    token_endpoint_auth_methods_supported: oidc.token_endpoint_auth_methods_supported,
    code_challenge_methods_supported: oidc.code_challenge_methods_supported,
  }
}

export function getOAuthProtectedResourceMetadata(origin = getSiteOriginString()): Record<string, unknown> {
  const oidc = getOpenIdConfiguration()
  const docs = site.urls.docs.replace(/\/$/, '')

  return {
    resource: origin,
    authorization_servers: [String(oidc.issuer)],
    scopes_supported: oidc.scopes_supported,
    bearer_methods_supported: ['header'],
    resource_name: 'ClawQL',
    resource_documentation: `${docs}/spec-configuration`,
  }
}

export function getA2aAgentCard(origin = getSiteOriginString()): Record<string, unknown> {
  const docs = site.urls.docs.replace(/\/$/, '')

  return {
    name: 'ClawQL',
    description:
      'ClawQL provides the Agentic Gateway as the Foundational Platform for Auditable Production AI — Regional Hubs, Dedicated Virtual Gateways, Edge swarm, and agentic commerce discovery.',
    version: '8.0.0',
    // Discovery URL for the agent card surface — not a Streamable HTTP MCP endpoint.
    url: `${docs}/getting-started`,
    provider: {
      organization: 'ClawQL',
      url: origin,
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [
        {
          uri: 'https://github.com/google-agentic-commerce/ap2/tree/v0.1',
          description:
            'ClawQL marketing-site commerce discovery — merchant role; live adapters on self-hosted ClawQL / docs stubs.',
          params: { roles: ['merchant'] },
        },
      ],
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: 'search-execute',
        name: 'Search and execute APIs',
        description:
          'Discover operationIds with search, then run validated execute calls against OpenAPI, GraphQL, and gRPC providers.',
        tags: ['mcp', 'openapi', 'graphql', 'grpc'],
        examples: ['List Cloudflare zones', 'Create a Linear issue from vault context'],
      },
      {
        id: 'vault-memory',
        name: 'Vault memory recall and ingest',
        description: 'Persist and recall durable session context in an Obsidian-compatible vault.',
        tags: ['memory', 'obsidian', 'vault'],
        examples: ['Recall prior debugging notes', 'Ingest a decision after a deploy'],
      },
    ],
    skillsUrl: `${origin}/.well-known/agent-skills/index.json`,
    documentationUrl: docs,
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    security: [{ bearer: [] }],
  }
}

export function getAgentSkillsIndex(origin = getSiteOriginString()): Record<string, unknown> {
  const docs = site.urls.docs.replace(/\/$/, '')

  return {
    $schema: AGENT_SKILLS_SCHEMA,
    skills: [
      {
        name: 'clawql-search-workflows',
        type: 'skill-md',
        description: 'Use ClawQL search to discover correct operationIds before execute calls.',
        url: `${docs}/.well-known/agent-skills/clawql-search-workflows/SKILL.md`,
      },
      {
        name: 'clawql-execute-workflows',
        type: 'skill-md',
        description: 'Execute discovered API operations safely with argument validation.',
        url: `${docs}/.well-known/agent-skills/clawql-execute-workflows/SKILL.md`,
      },
      {
        name: 'clawql-vault-memory',
        type: 'skill-md',
        description: 'Persist durable outcomes with memory_ingest and recall with memory_recall.',
        url: `${docs}/.well-known/agent-skills/clawql-vault-memory/SKILL.md`,
      },
    ],
  }
}

export function buildAuthMd(origin = getSiteOriginString()): string {
  const docs = site.urls.docs.replace(/\/$/, '')

  return `# auth.md

Agent authentication and registration discovery for **${origin}**.

ClawQL is an MCP platform. **Self-host Streamable HTTP** with \`npx -p clawql-mcp clawql-mcp-http\` (path \`/mcp\`, OAuth + RFC 9728 when enabled). This marketing site publishes discovery metadata (server card, OAuth well-known stubs). A public hosted MCP URL is advertised in the server card **only** when \`NEXT_PUBLIC_MCP_STREAMABLE_HTTP_URL\` is set at build time — do not assume \`${docs}/mcp\` speaks MCP (docs are HTML).

MCP docs: [${docs}/mcp/mcp-tools](${docs}/mcp/mcp-tools) · Getting started: [${docs}/getting-started](${docs}/getting-started)

## Audience

- Software agents connecting to ClawQL MCP tools (\`search\`, \`execute\`, \`memory_*\`, optional IDP tools).
- Human operators provisioning API tokens for upstream providers (Google, Cloudflare, GitHub, etc.).

## OAuth Protected Resource

- Protected resource metadata: \`${origin}/.well-known/oauth-protected-resource\`
- Resource identifier: \`${origin}\`
- Authorization server: \`https://accounts.google.com\` (Google OIDC — used for upstream API tokens in self-hosted and hosted deployments).
- Bearer methods: \`header\`

## Authorization server metadata

- \`${origin}/.well-known/oauth-authorization-server\`
- \`${origin}/.well-known/openid-configuration\`

## Agent registration

Hosted ClawQL accounts: request early access at [${origin}/signup/](${origin}/signup/) (managed waitlist). Self-hosted operators run \`npx clawql-mcp\` (or a local install) and configure MCP in Cursor, Claude, or other MCP clients — see [${docs}/getting-started](${docs}/getting-started).

\`\`\`json
{
  "agent_auth": {
    "skill": "clawql-mcp-client",
    "register_uri": "${origin}/signup/",
    "methods": [
      {
        "type": "human_provisioning",
        "description": "Operator creates account or self-hosts; MCP URL and tokens configured in the client."
      }
    ],
    "identity_types_supported": ["unauthenticated", "identity_assertion"],
    "identity_assertion": {
      "assertion_types_supported": [
        "urn:ietf:params:oauth:token-type:id-jag",
        "verified_email"
      ],
      "credential_types_supported": ["bearer"]
    }
  }
}
\`\`\`

## Documentation

- MCP tools reference: [${docs}/tools](${docs}/tools)
- MCP Server Card: [${origin}/.well-known/mcp/server-card.json](${origin}/.well-known/mcp/server-card.json)
`
}

export function buildHomeMarkdown(origin = getSiteOriginString()): string {
  const docs = site.urls.docs.replace(/\/$/, '')

  return `# ClawQL — MCP for API discovery and execution

${site.description}

## Product summary

${site.earlyAccess.summary}

## Install

\`\`\`bash
${site.installCommand}
\`\`\`

## Key links

- Documentation: ${docs}
- Getting started: ${docs}/getting-started
- GitHub: ${site.urls.github}
- Sign up: ${origin}/signup/
- Pricing: ${origin}/pricing/

## MCP tool tiers

ClawQL exposes tiered MCP tools (search, execute, memory, optional IDP and enterprise modules). See the homepage sections **Tools**, **Workflows**, **IDP**, and **Security** for the full marketing overview.

## Agent discovery on this site

- robots.txt and sitemap.xml for crawlers
- \`/.well-known/mcp/server-card.json\` — MCP Server Card
- \`/.well-known/agent-card.json\` — A2A Agent Card
- \`/.well-known/agent-skills/index.json\` — Agent Skills index
- \`/.well-known/api-catalog\` — RFC 9727 API catalog
- \`/auth.md\` — Auth.md registration discovery
`
}

/** Paths exported in agent-markdown.json for Accept: text/markdown negotiation. */
export function getAgentMarkdownMap(origin = getSiteOriginString()): Record<string, string> {
  const docs = site.urls.docs.replace(/\/$/, '')

  return {
    '/': buildHomeMarkdown(origin),
    '/pricing': `# Pricing\n\nClawQL pricing — self-host free on Apache 2.0 or request early access for managed hosting.\n\nSee ${origin}/pricing/ for tier details.`,
    '/about': `# About ClawQL\n\nClawQL provides the Agentic Gateway as the Foundational Platform for Auditable Production AI.\n\nSee ${origin}/about/ for mission and ecosystem overview.`,
    '/signup': `# Sign up\n\nRequest early access (managed waitlist) or self-host free.\n\n${origin}/signup/`,
    '/privacy-policy': `# Privacy Policy\n\nSee ${origin}/privacy-policy/ for the full policy.`,
    '/legal': `# Legal drafts (DRAFT)\n\nLawyer-review Terms, DPA, and service-level wording — not binding, not legal advice.\n\n${origin}/legal/`,
    '/legal/terms': `# Terms of Service (DRAFT)\n\nNot binding. See ${origin}/legal/terms/ and docs/legal/DRAFT-terms-of-service.md.`,
    '/legal/dpa': `# DPA & subprocessors (DRAFT)\n\nNot binding. See ${origin}/legal/dpa/ and docs/legal/DRAFT-dpa.md.`,
    '/legal/sla': `# Service level (DRAFT)\n\nEnterprise SLA available on request. See ${origin}/legal/sla/ and docs/legal/DRAFT-service-level.md.`,
    '/industries': `# Industries\n\nVertical workflows for lending, real estate, surveillance, government, healthcare, legal, insurance, and education.\n\n${origin}/industries/`,
    '/idp': `# Intelligent Document Processing\n\nClawQL IDP — full document lifecycle (ingest → VDR), flat Starter pricing vs ABBYY / Hyperscience / Intralinks, Helm deploy or request early access.\n\nSee ${origin}/idp/.`,
    '/agents': `# Agentic Platform\n\nClawQL agents decide when to act, enumerate institutional knowledge exactly, scaffold their own browser interfaces via /mcp-ui, and prove everything on a WORM trail. Streams + ontology structured recall + clawql-tee.\n\nSee ${origin}/agents/.\n\nSpecs: ${docs}/streams/clawql-streams · ${docs}/mcp/mcp-ui · ${docs}/streams/clawql-tee`,
    '/streams': `# ClawQL Streams\n\nEvent-driven autonomous agents with WORM audit and Protocol Fabric (Core + mcp-api-adapter) — Durable Object / K8s scale. Fabric section: ${origin}/streams/#fabric\n\nSee ${origin}/streams/.\n\nSpecs: ${docs}/streams/clawql-streams · ${docs}/streams/clawql-durable-objects · ${docs}/mcp/protocol-fabric`,
    '/security': `# ClawQL Security\n\nDefense-in-depth stack: supply chain, model weights, identity, tool-call gate (Panguard/ATR), information-flow, containment, redaction, detect & respond, WORM audit, optional hardware TEE.\n\nSee ${origin}/security/.\n\nDocs: ${docs}/security`,
    '/durability': `# Durability\n\nCrash durability narrative with lab evidence. See ${origin}/durability/.\n\nBenchmarks: ${origin}/benchmarks/#durability`,
    '/governance': `# Governance\n\nOutside-the-agent controls for tool calls — classify, check, approve, inject credentials, execute, label, audit. Panguard ATR opt-in on standard; forced under regulated.\n\nSee ${origin}/governance/.`,
    '/ontology': `# Ontology\n\nClawQL's ontology layer — typed entities, relationships, and actions on a graph for exact retrieval and type-scoped policy.\n\nSee ${origin}/ontology/.\n\nArchitecture: ${docs}/architecture/enterprise-ontology`,
    '/data-handling': `# How we handle your data\n\nPractical data-handling narrative for self-host and managed Cloud. Pairs with ${origin}/privacy-policy/.\n\nSee ${origin}/data-handling/.`,
    '/cloud': `# ClawQL Cloud\n\nManaged hosting early access — MCP gateway + IDP today; durable agents and dedicated isolation planned. Local WORM on by default; remote durable on paid / regulated.\n\nSee ${origin}/cloud/.`,
    '/integrations': `# Integrations\n\nMCP clients, opt-in providers, IDP, inference, and ops hooks — honest statuses.\n\nSee ${origin}/integrations/.`,
    '/inference': `# Inference\n\nOpenAI-compatible /v1 control plane with OpenRouter or BYOK, policy, cache, and audit lineage.\n\nSee ${origin}/inference/.\n\nDocs: ${docs}/getting-started/inference`,
    '/enterprise': `# Enterprise\n\nRegulated-buyer overview — self-host, Cloud early access, regulated profile. No FedRAMP / SOC 2 Type II report claimed.\n\nSee ${origin}/enterprise/.`,
    '/demo/cost-plus-drugs': `# Cost Plus Drugs × ClawQL demo\n\nIndependent ClawQL governance demo (not affiliated with or endorsed by Cost Plus Drugs). Federates their public pricing MCP for reads, parks mock refill writes for digest-bound human approval, BAA-aware PHI routing, ~950× token compaction vs full catalog, and hash-chained audit. Not medical advice; mock orders only.\n\nSee ${origin}/demo/cost-plus-drugs/.\n\nExample: https://github.com/danielsmithdevelopment/ClawQL/tree/main/docs/examples/cost-plus-drugs-governance`,
  }
}

export function getLinkHeaderValue(origin = getSiteOriginString()): string {
  const docs = site.urls.docs.replace(/\/$/, '')

  return [
    `<${origin}/sitemap.xml>; rel="sitemap"`,
    `</llms.txt>; rel="alternate"; type="text/plain"`,
    `</auth.md>; rel="alternate"; type="text/markdown"`,
    `</.well-known/api-catalog>; rel="api-catalog"`,
    `</.well-known/mcp/server-card.json>; rel="service-desc"`,
    `</.well-known/agent-card.json>; rel="agent-card"; type="application/json"`,
    `</.well-known/payments.json>; rel="payment-method"`,
    `<${docs}>; rel="service-doc"`,
    `</auth.md>; rel="describedby"`,
    `<${docs}/api/health>; rel="status"`,
  ].join(', ')
}

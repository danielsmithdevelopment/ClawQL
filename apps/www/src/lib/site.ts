export const site = {
  name: 'ClawQL',
  tagline: 'Agentic Infrastructure for Regulated Industries',
  description:
    'ClawQL is agentic infrastructure for production work in regulated industries. Autonomous event-driven agents, structured institutional knowledge recall, optional hardware attestation (clawql-tee; software-simulated today, hardware adapters planned), and a hash-chained WORM audit trail on every action (local trail on by default; remote durable copies default on Cloud paid tiers and the regulated profile). Apache 2.0.',
  earlyAccess: {
    badge: 'Early access waitlist — self-host free today',
    summary:
      'ClawQL is agentic infrastructure for production work in regulated industries — Protocol Fabric, Streams, structured memory, optional hardware attestation (clawql-tee; software-simulated today), and hash-chained WORM audit. Self-host free on Apache 2.0, or request early access for managed hosting.',
    pricingNote:
      'Self-host free forever on Apache 2.0, or request early access for managed hosting. One MCP endpoint on every tier — same URL when you upgrade. Gateway tiers include vault memory; Teams adds Onyx; IDP tiers (Starter $299+) activate document processing on a dedicated tenant.',
  },
  waitlistPromise: 'Request early access or self-host free with npx or Helm — full Apache 2.0 stack, no license fee.',
  urls: {
    home: '/',
    docs: 'https://docs.clawql.com',
    github: 'https://github.com/danielsmithdevelopment/ClawQL',
    releases: 'https://github.com/danielsmithdevelopment/ClawQL/releases',
    npm: 'https://www.npmjs.com/package/clawql-mcp',
    signup: '/signup',
    /** Managed console (apps/dashboard) — Sign in / post-Checkout handoff. */
    console: 'https://cloud.clawql.com',
    pricing: '/pricing',
    about: '/about',
    /** Equal-arm multi-gateway + Cloudflare multiturn benchmarks. */
    benchmarks: '/benchmarks',
    /** Crash durability narrative (lab v4 evidence) — full tables on /benchmarks#durability. */
    durability: '/durability',
    /** Typed ontology layer narrative (graph + structured recall). */
    ontology: '/ontology',
    /** Outside-the-agent governance narrative. */
    governance: '/governance',
    /** Managed Cloud product narrative (early access + planned workloads). */
    cloud: '/cloud',
    /** Practical data-handling narrative (pairs with /privacy-policy). */
    dataHandling: '/data-handling',
    /** Integrations catalog (honest statuses). */
    integrations: '/integrations',
    /** Inference control-plane marketing landing. */
    inference: '/inference',
    /** Enterprise / regulated-buyer marketing landing. */
    enterprise: '/enterprise',
    /** Defense-in-depth security stack (marketing). */
    security: '/security',
    /** Public status surface (gateway health + components). */
    status: '/status',
    /** X / Twitter. */
    twitter: 'https://x.com/clawql',
    /** Public IDP (intelligent document processing) marketing landing. */
    idp: '/idp',
    /** ClawQL Streams — event-driven agents + Protocol Fabric (see #fabric). */
    streams: '/streams',
    /** Protocol Fabric canonical marketing URL (section on Streams). */
    protocolFabric: '/streams#fabric',
    /** Agentic Platform marketing landing — Streams + ontology + /mcp-ui + TEE. */
    agents: '/agents',
    privacy: '/privacy-policy',
    /** Counsel-review legal drafts (DRAFT / noindex — not binding). */
    legal: '/legal',
    legalTerms: '/legal/terms',
    legalDpa: '/legal/dpa',
    legalSla: '/legal/sla',
    /** HTML contact page (agents: also /contact.md). */
    contact: '/contact',
    contactEmail: 'mailto:hello@clawql.com',
    /** Cost Plus Drugs × ClawQL healthcare governance demo (public pricing MCP + mock writes). */
    costPlusDrugsDemo: '/demo/cost-plus-drugs',
  },
  installCommand: 'npx clawql-mcp',
  /** Example providers — catalog is empty by default; opt in via CLAWQL_PROVIDER / providers.pack / CLAWQL_TIER. */
  providers: ['Cloudflare', 'GitHub', 'Slack', 'Linear', 'Notion', 'Onyx'],
  providersNote:
    'Provider catalog is empty by default in 8.0 — opt in with CLAWQL_PROVIDER=default, Helm providers.pack, or CLAWQL_TIER.',
} as const

/** Edge gateway origin — override with NEXT_PUBLIC_CLAWQL_GATEWAY_URL at build time. */
export const gatewayUrl = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env = (globalThis as any)?.process?.env as Record<string, string | undefined> | undefined
    return env?.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim() || 'https://gateway.clawql.app'
  } catch {
    return 'https://gateway.clawql.app'
  }
})()

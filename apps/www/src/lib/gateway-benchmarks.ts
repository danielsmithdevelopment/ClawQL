/**
 * Equal-arm multi-gateway benchmark board for clawql.com/benchmarks.
 * Source: docs/benchmarks/gateway-multi-comparison (N=12/24 multiturn + path matrix).
 * Host-bound — re-run on a dedicated bench host before tightening external claims.
 *
 * Token columns (definitions / discovery / results / combined) are from the compact
 * search+execute remeasure (PR #1330). Latency/RSS on transport rows still cite the
 * transport-matrix host run until that artifact is remeasured.
 *
 * Executor v2 numbers on this page were measured on beta builds (primarily β.15).
 * Remeasure against Executor 2.0.0 stable is in progress — label every published
 * v2 cell until that remasure lands.
 */

/** Shared label for Executor v2 β figures pending a stable remasure. */
export const executorV2BetaMeasureNote =
  'Measured on Executor 2.0.0-β.15 · remeasure on 2.0.0 in progress'

/** Set to an R2 (or CDN) HTTPS URL when the ~84s walkthrough is ready to embed. */
export const BENCHMARK_VIDEO_SRC: string | null = null

export const BENCHMARK_VIDEO_META = {
  durationSeconds: 84,
  approxSizeMb: 11,
  placeholderLabel: 'Walkthrough video',
  placeholderHint: '≈84 seconds · ~11 MB — will stream from object storage when published',
} as const

/**
 * Provenance for publish cells — flip Cloudflare / Executor-v2 / transport-latency
 * when those boards remeasure under the same compact agent-facing JSON path.
 */
export const gatewayTokenBoardProvenance = {
  compactSearchExecute: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-multiturn.json',
    note: 'Full remasure: clawql+executor+mcpjungle+agentgateway+bifrost+bifrost_codemode+obot @N=12/24',
  },
  bifrostEqualArm: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-multiturn-bifrost.json',
    note: 'Code Mode 2.25× / classic 3.95× vs Ontologiql combined @12 (same-run remasure)',
  },
  obotEqualArm: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-multiturn-obot.json',
    note: 'Obot mcp-connect remote catalog — classic 3.95× (same fat aggregator path)',
  },
  interleaved10k: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-cmp-10k.json',
    note: 'Ontologiql best p50 e2e/cost; Executor row is v2 β (build unstated) — remeasure on 2.0.0 in progress; p99/p999 host-bound — no tail-latency win claim',
  },
  chaosTopologyA: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-cmp-chaos-slim.json',
    note: 'Ontologiql 79/80 · MCPJungle 151/152 · agentgateway 63/64 · Executor HTTP /mcp 29/30 on β (β build unstated in artifact; remeasure on 2.0.0 in progress; stdio still blocked)',
  },
  transportMatrixLatencyRss: {
    status: 'stale_host_run' as const,
    note: 'Token-scorecard flow p50/p999 + RSS still from transport-matrix host artifact (not the 10k single-call board)',
  },
  executorV2EqualArm: {
    status: 'pending_stable_remeasure' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/gateway-multi-comparison/gateway-multi-multiturn-executor-v2.json',
    note: 'HTTP /mcp on 2.0.0-β.15: combined 29 927 — 3.38× vs publish Ontologiql 8 866 · remeasure on 2.0.0 in progress',
  },
  cloudflareMultiturn: {
    status: 'current' as const,
    measuredAt: '2026-10-17',
    artifact: 'docs/benchmarks/cloudflare-multiturn/board-summary-n10000-r3.json',
    note: 'Post–compact-execute 3×10k: known_op 1710 (−123); see /benchmarks#cf',
  },
} as const

export const gatewayBenchmarkHeadline = 'Most efficient governed MCP gateway — measured, not marketed.'

export const gatewayBenchmarkSummary =
  'Equal-arm board: same multiturn harness, same 40-tool fat catalog, same task success. Full remasure 2026-10-17: Ontologiql 8 866 combined @12 — ~4× leaner than aggregators / Obot / Bifrost classic, 2.25× leaner than Bifrost Code Mode, 3.38× leaner than Executor 2.0.0-β.15 (remeasure on 2.0.0 in progress), 6× leaner than historical Executor v1.6.10, equal task success. vs fair direct-HTTP baseline: −26 136 (−75%). Interleaved n=10k: Ontologiql best p50 e2e (1.02 ms) and gateway cost (0.70 ms). Topology-A chaos: Ontologiql 79 · Executor HTTP 29 (β) · MCPJungle still leads (151).'

export const gatewayBenchmarkClaim =
  'Fewest I/O tokens among measured MCP aggregators and live Executor (v1 historical + v2 β.15), same harness, equal task success. Executor v2 cells: remeasure on 2.0.0 in progress.'
export type GatewayCompetitorColumn = 'Ontologiql' | 'Executor' | 'MCPJungle' | 'agentgateway'

export const gatewayCompetitorColumns: GatewayCompetitorColumn[] = ['Ontologiql', 'Executor', 'MCPJungle', 'agentgateway']

export type GatewayFeatureRow = {
  feature: string
  values: Record<GatewayCompetitorColumn, string | boolean>
  footnote?: string
}

/** Competitive landscape — hot-path capability + platform surface (honest empties). */
export const gatewayFeatureRows: GatewayFeatureRow[] = [
  {
    feature: 'Auth / capability gate on the hot path',
    values: {
      Ontologiql: true,
      Executor: 'Per-tool policy',
      MCPJungle: 'Optional',
      agentgateway: 'Optional',
    },
    footnote:
      'Executor: allow / approve / block per tool (credential inject host-side). Not an ATR-style capability token. Reconfirm against 2.0.0 docs when remasuring.',
  },
  {
    feature: 'Operation risk / policy',
    values: { Ontologiql: true, Executor: true, MCPJungle: false, agentgateway: false },
    footnote:
      'Executor ships policies.block, per-tool approvals, and a stock destructive-write pause — consistent with the governance cells. Ontologiql bench runs ALLOW_NO_ENFORCEMENT; the gate is still present.',
  },
  {
    feature: 'Ephemeral audit ring',
    values: { Ontologiql: true, Executor: false, MCPJungle: false, agentgateway: false },
  },
  {
    feature: 'Output redaction hooks',
    values: { Ontologiql: true, Executor: false, MCPJungle: false, agentgateway: false },
    footnote: 'Available in Ontologiql; unused on the pets fixture.',
  },
  {
    feature: 'Result projection (where / fields)',
    values: {
      Ontologiql: 'Gateway-enforced',
      Executor: 'Pass-through',
      MCPJungle: false,
      agentgateway: false,
    },
    footnote: 'Primary token win on this board — Ontologiql shrinks fat results at the gateway.',
  },
  {
    feature: 'Multi-tool catalog discovery',
    values: {
      Ontologiql: 'Server-side search',
      Executor: 'Code / N/A',
      MCPJungle: 'Full tools/list',
      agentgateway: 'Full tools/list',
    },
  },
  {
    feature: 'Upstream HTTP to equal mock',
    values: { Ontologiql: true, Executor: 'Sandbox (upstream=0)', MCPJungle: true, agentgateway: true },
  },
  {
    feature: 'Persistent agent memory (vault)',
    values: { Ontologiql: true, Executor: false, MCPJungle: false, agentgateway: false },
  },
  {
    feature: 'Semantic enterprise search',
    values: { Ontologiql: 'Onyx', Executor: false, MCPJungle: false, agentgateway: false },
  },
  {
    feature: 'WORM / Merkle audit trail',
    values: { Ontologiql: true, Executor: 'Unverified for v2', MCPJungle: false, agentgateway: false },
    footnote: 'Prior “Basic log” claim not re-verified against Executor 2 docs — leave unverified until remasure.',
  },
  {
    feature: 'Unlimited executions (no meter)',
    values: {
      Ontologiql: true,
      Executor: 'Unverified for v2',
      MCPJungle: 'Self-host',
      agentgateway: 'Self-host',
    },
    footnote: 'Prior “Capped + overage” was a v1 product claim — recheck against Executor 2 pricing before republishing.',
  },
  {
    feature: '12-turn I/O tokens vs fair baseline',
    values: {
      Ontologiql: '−26 136 (−75%)',
      Executor: '+18 704 (v1 hist.) / −5 075 (β.15†)',
      MCPJungle: '+320',
      agentgateway: 'Match',
    },
    footnote:
      'combined @12 = definitions + Σ discovery + Σ results. Baseline defs pinned to agentgateway tools/list. †Executor 2.0.0-β.15 — remeasure on 2.0.0 in progress. v1.6.10 is historical.',
  },
]

export type TokenScorecardRow = {
  arm: string
  highlight?: boolean
  definitions: string
  discovery: string
  results: string
  combined: string
  vsDirect: string
  flowP50: string
  flowP999: string
  rssMed: string
  taskSuccess: string
  note?: string
}

/**
 * N=12 multiturn board (classic Layer1-once + Σ Layer2).
 * Token columns: compact search+execute remeasure 2026-10-17.
 * Flow/RSS: prior transport-matrix host run (latency unchanged by JSON format).
 */
export const tokenScorecardRows: TokenScorecardRow[] = [
  {
    arm: 'Direct HTTP',
    definitions: '5 520',
    discovery: '0',
    results: '29 482',
    combined: '35 002',
    vsDirect: 'baseline',
    flowP50: '2.2',
    flowP999: '9.4',
    rssMed: '—',
    taskSuccess: 'PASS',
    note: 'No gateway process. Defs = agentgateway serialization of the same 40 ops.',
  },
  {
    arm: 'Ontologiql Node stdio',
    highlight: true,
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '18.7',
    flowP999: '49.5',
    rssMed: '665',
    taskSuccess: 'PASS',
    note: 'stdio · compact search+execute · transport latency/RSS from matrix artifact',
  },
  {
    arm: 'Ontologiql Bun stdio',
    highlight: true,
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '16.0',
    flowP999: '39.5',
    rssMed: '344',
    taskSuccess: 'PASS',
    note: 'stdio · same tokens; lowest Ontologiql flow p50 on this host',
  },
  {
    arm: 'Ontologiql Node HTTP',
    highlight: true,
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '45.9',
    flowP999: '391.1',
    rssMed: '740',
    taskSuccess: 'PASS',
    note: 'Streamable HTTP · fair latency peer for Executor v2',
  },
  {
    arm: 'Ontologiql Bun HTTP',
    highlight: true,
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '38.9',
    flowP999: '364.5',
    rssMed: '340',
    taskSuccess: 'PASS',
    note: 'Streamable HTTP · Bun RSS ≈ Bun stdio',
  },
  {
    arm: 'Ontologiql Node gRPC',
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '138.7',
    flowP999: '292.2',
    rssMed: '700',
    taskSuccess: 'PASS',
    note: 'gRPC MCP · Ontologiql-only on this board (peers have no gRPC MCP). Same compact token recipe; slower than HTTP for small tool calls.',
  },
  {
    arm: 'Ontologiql Bun gRPC',
    definitions: '348',
    discovery: '3 732',
    results: '4 786',
    combined: '8 866',
    vsDirect: '−26 136',
    flowP50: '137.3',
    flowP999: '254.7',
    rssMed: '335',
    taskSuccess: 'PASS',
    note: 'gRPC MCP · Bun keeps RSS low; latency still ~7× stdio on this payload size',
  },
  {
    arm: 'Executor 1.6.10 (historical)',
    definitions: '128',
    discovery: '0',
    results: '53 578',
    combined: '53 706',
    vsDirect: '+18 704',
    flowP50: '64.4',
    flowP999: '106.6',
    rssMed: '213',
    taskSuccess: 'PASS',
    note: 'Historical v1 stable · stdio (`executor mcp`) · fat return / pretty-print tax. Discovery=0. Retained for continuity; not a live v2 peer.',
  },
  {
    arm: 'Executor 2.0.0-β.15',
    definitions: '181',
    discovery: '0',
    results: '29 746',
    combined: '29 927',
    vsDirect: '−5 075',
    flowP50: '73.5',
    flowP999: '143.2',
    rssMed: '927',
    taskSuccess: 'PASS',
    note: `${executorV2BetaMeasureNote} · HTTP /mcp remasured 2026-10-17 · 3.38× vs Ontologiql 8 866 (−21 061 tokens) · vsDirect −5 075 · compare latency to Ontologiql Node/Bun HTTP`,
  },
  {
    arm: 'MCPJungle',
    definitions: '5 840',
    discovery: '0',
    results: '29 482',
    combined: '35 322',
    vsDirect: '+320',
    flowP50: '15.4',
    flowP999: '135.0',
    rssMed: '153',
    taskSuccess: 'PASS',
    note: '3.98× vs Ontologiql combined @12',
  },
  {
    arm: 'agentgateway',
    definitions: '5 520',
    discovery: '0',
    results: '29 482',
    combined: '35 002',
    vsDirect: 'match',
    flowP50: '13.6',
    flowP999: '330.9',
    rssMed: '214',
    taskSuccess: 'PASS',
    note: '3.95× vs Ontologiql combined @12 · same fat path as Bifrost classic / Obot',
  },
  {
    arm: 'Bifrost classic',
    definitions: '5 520',
    discovery: '0',
    results: '29 482',
    combined: '35 002',
    vsDirect: 'match',
    flowP50: '3.0',
    flowP999: '—',
    rssMed: '—',
    taskSuccess: 'PASS',
    note: '3.95× vs Ontologiql @12 · full tools/list + fat callTool via /mcp · mean flow from remasure',
  },
  {
    arm: 'Bifrost Code Mode',
    definitions: '3 459',
    discovery: '0',
    results: '16 518',
    combined: '19 977',
    vsDirect: '−15 025',
    flowP50: '3.9',
    flowP999: '—',
    rssMed: '—',
    taskSuccess: 'PASS',
    note: '2.25× vs Ontologiql @12 (weighted 2.04×) · Layer2 includes TOOL print dump',
  },
  {
    arm: 'Obot',
    definitions: '5 520',
    discovery: '0',
    results: '29 482',
    combined: '35 002',
    vsDirect: 'match',
    flowP50: '21.7',
    flowP999: '—',
    rssMed: '—',
    taskSuccess: 'PASS',
    note: '3.95× vs Ontologiql @12 · equal-arm catalog via Obot mcp-connect (remote multi-user entry)',
  },
]

export type LatencyScorecardRow = {
  arm: string
  highlight?: boolean
  e2e: string
  gatewayCost: string
  rssMed: string
  listTok: string
  invokedSchema: string
  resultTok: string
}

/** Interleaved n=10 000 single-call board — remasured 2026-10-17. */
export const latencyScorecardRows: LatencyScorecardRow[] = [
  {
    arm: 'Ontologiql',
    highlight: true,
    e2e: '1.02 / 2.33 / 7.80 / 11.27',
    gatewayCost: '0.70 / 6.70 / 10.93',
    rssMed: '389',
    listTok: '1 240',
    invokedSchema: '178',
    resultTok: '28',
  },
  {
    arm: 'Executor (v2 β · build unstated)',
    e2e: '2.39 / 7.86 / 10.96 / 22.78',
    gatewayCost: '2.39 / 10.96 / 22.78',
    rssMed: '255',
    listTok: '2 281',
    invokedSchema: '128',
    resultTok: '59',
  },
  {
    arm: 'MCPJungle',
    e2e: '1.37 / 6.26 / 9.01 / 14.47',
    gatewayCost: '1.05 / 8.66 / 13.62',
    rssMed: '151',
    listTok: '46',
    invokedSchema: '46',
    resultTok: '28',
  },
  {
    arm: 'agentgateway',
    e2e: '1.17 / 4.66 / 8.89 / 14.33',
    gatewayCost: '0.85 / 8.51 / 13.14',
    rssMed: '216',
    listTok: '37',
    invokedSchema: '37',
    resultTok: '28',
  },
]

export const gatewayBenchmarkHonesty = [
  {
    title: 'What we claim',
    body: 'Fewest tokens among measured MCP aggregators, Bifrost (classic + Code Mode), Obot, and Executor 2.0.0-β.15 with equal task success — Ontologiql 8 866 combined @12 (3.38× vs that β build; remeasure on 2.0.0 in progress). Best p50 e2e and governed gateway cost on the remasured n=10 000 interleaved board.',
  },
  {
    title: 'What we do not claim',
    body: 'Scale-out concurrency wins. Memory wins. p999 latency wins (tails moved up on the remasure host). Mixing Executor v2 β latency with Ontologiql Bun stdio. Category-wide supremacy until remaining roadmap peers (TrueFoundry, Uber technique, …) clear the equal-arm minimum set — see /benchmarks#dominance. Bifrost 2.25× / 3.95×, Obot 3.95×, and Executor β.15 3.38× are measured on the dated boards above.',
  },
  {
    title: 'Executor version scope',
    body: 'Historical v1.6.10: fat return, +18 704 vs baseline (53 706 combined) — retained as a labeled historical row, not a live peer. v2 β.15 HTTP remasure: 29 927 combined (−5 075 vs baseline) — 3.38× vs Ontologiql 8 866; compact envelope credited. Remeasure on 2.0.0 in progress. Topology-A Executor chaos: HTTP /mcp 29/30 on a β build (β version unstated in artifact; p99 110 ms); stdio remasure still blocked (daemon Unauthorized) — historical 23/24 retained.',
  },
  {
    title: 'Ontologiql transport matrix',
    body: 'Node/Bun × stdio/HTTP/gRPC on the same search→execute recipe. Tokens match across transports (8 866 after compact JSON). Fastest: Bun stdio (16.0 ms p50). HTTP is the fair peer for Executor v2 β (Ontologiql Node HTTP 45.9 vs Executor β.15 73.5). gRPC is Ontologiql-only here and slower on this small-payload board (~138 ms) — prefer it for large CallTool bodies.',
  },
  {
    title: 'Concurrency (topology A)',
    body: 'Until-break remasure: Ontologiql 79/80, Executor HTTP 29/30 (β), MCPJungle 151/152 (still leads), agentgateway 63/64. Publishable chaos observation vs that β build — not a scale-out win; remeasure on 2.0.0 in progress. Topology B (4× behind LB) still required before any scale-out claim.',
  },
  {
    title: 'Next Ontologiql lever',
    body: 'Discovery is ~42% of Ontologiql’s combined @12 (3 732 / 8 866). Skip-search when the agent already knows the operationId (MT_CLAWQL_DISCOVERY=once / known-op path) cuts more without touching projection. Cloudflare zone-audit tokens remasured post–compact-execute (known_op 1 710).',
  },
] as const

export const gatewayBenchmarkLinks = [
  {
    label: 'Fail-closed security (governance)',
    href: '/benchmarks/#governance',
    detail: 'Panguard vault-write deny — Ontologiql 5/5 vs Obot 2/5 on equal-arm fixture',
  },
  {
    label: 'Durability · crash boards',
    href: '/benchmarks/#durability',
    detail: 'N=1000 fleet kill on celld 0.4.0 · 0 duplicates · outcome unknown · ~12s failover',
  },
  {
    label: 'History density · Infinity',
    href: '/benchmarks/#program-density',
    detail: '100k vs 77.5k · ~29% more matched histories under 8 GiB',
  },
  {
    label: 'Dominance roadmap',
    href: '/benchmarks/#dominance',
    detail: 'Peers not yet on the board + minimum criteria for a category claim',
  },
  {
    label: 'Cloudflare multiturn artifacts',
    href: 'https://github.com/danielsmithdevelopment/ClawQL/tree/main/docs/benchmarks/cloudflare-multiturn',
    detail: 'Zone-audit board summary, HTTP + stdio concurrency JSON',
  },
  {
    label: 'Fan-out / join board (docs)',
    href: 'https://github.com/danielsmithdevelopment/ClawQL/tree/main/docs/benchmarks/cloudflare-multiturn/fanout-join',
    detail: 'Program promotion board · scripted claim + real-model gate artifacts',
  },
  {
    label: 'Executor latency board',
    href: '/benchmarks/executor-comparison/',
    detail: 'Earlier side-by-side latency artifacts',
  },
  {
    label: 'Multi-gateway method (docs)',
    href: 'https://docs.ontologiql.com/benchmarks/gateway-multi-comparison',
    detail: 'Equal-arm pets catalog contract, regenerate commands',
  },
  {
    label: 'Context-compression essay',
    href: 'https://pragmaticvectors.com/posts/both-sides-of-context-compression',
    detail: 'Why Layer 2 projection compounds the same way on both sides',
  },
] as const

export const gatewayBenchmarkMeta = {
  measuredLabel: 'Full remasure Oct 2026 · compact search+execute · MT + 10k + chaos A · host-bound',
  multiturnLabel: 'N=12 / C=40 fat catalog · classic Layer1-once + Σ Layer2 · Obot + Bifrost on board',
  latencyLabel: 'n=10 000 interleaved · remasured 2026-10-17',
  artifactMultiturn: 'gateway-multi-multiturn.json',
  artifactMultiturn24: 'gateway-multi-multiturn-24.json',
  artifactBifrost: 'gateway-multi-multiturn-bifrost.json',
  artifactObot: 'gateway-multi-multiturn-obot.json',
  artifactTransportMatrix: 'gateway-multi-multiturn-clawql-transport-10k.json',
  artifactExecutorV2: 'gateway-multi-multiturn-executor-v2-equal-10k.json',
  artifactLatency: 'gateway-multi-cmp-10k.json',
  artifactChaos: 'gateway-multi-cmp-chaos-slim.json',
} as const

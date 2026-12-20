/**
 * Native MCP tool governance policy — every ClawQL-owned tool (not upstream
 * catalog execute) must declare how it participates in session IFC and
 * destructive parking.
 *
 * Security finding: tools that skip this policy bypass the same choke point
 * as `execute` (policy / data-flow / park). CI enumerates registered tools
 * against this table.
 */

export type NativeToolKind = "passthrough" | "read" | "write" | "destructive";

export type NativeToolPolicy = {
  readonly kind: NativeToolKind;
  /** IFC / risk sink label (source:<label>). */
  readonly specLabel: string;
  readonly notes?: string;
  /**
   * When `kind: "write"`, park under risk enforce like destructive (CC1 / C19).
   * Default false — only tools that can rewrite agent/gateway rules set this.
   * `kind: "destructive"` always parks when enforce is on.
   */
  readonly requireMandatePark?: boolean;
};

/**
 * Tools whose handlers already invoke execute-core (or resume) for the
 * side-effecting work. The wrap still runs proxy hooks; native park/IFC
 * here would double-gate — skip native gate body for these names.
 */
export const EXECUTE_PATH_TOOL_NAMES = new Set([
  "execute",
  "proxy_call",
  "submit_program_proposals",
  "resume",
  "webmcp_draft_execute",
]);

/**
 * Canonical native-tool policy table.
 * Unknown tools default to **destructive** (fail closed) until classified.
 */
export const NATIVE_TOOL_POLICY: Readonly<Record<string, NativeToolPolicy>> = {
  // Core discovery / meta (non-mutating)
  search: { kind: "passthrough", specLabel: "clawql-core", notes: "discovery" },
  cache: { kind: "passthrough", specLabel: "clawql-core", notes: "ephemeral scratch" },
  audit: { kind: "passthrough", specLabel: "clawql-core", notes: "audit list/append" },
  skills_list: { kind: "read", specLabel: "clawql-skills" },
  skills_get: { kind: "read", specLabel: "clawql-skills" },
  docs_search: { kind: "read", specLabel: "clawql-docs" },
  console_link: { kind: "passthrough", specLabel: "clawql-core" },
  sources_propose: {
    kind: "write",
    specLabel: "clawql-sources",
    notes: "has its own proposal park; SSRF checked in handler (no native mandate park)",
  },
  agent_chat_list_threads: { kind: "read", specLabel: "clawql-agent-chat" },
  agent_chat_start_child: {
    kind: "write",
    specLabel: "clawql-agent-chat",
    notes: "starts a child thread; child approval stays required",
  },
  agent_chat_prompt_child: {
    kind: "write",
    specLabel: "clawql-agent-chat",
    notes: "prompts a child; child approval stays required",
  },
  agent_chat_wait_child: { kind: "read", specLabel: "clawql-agent-chat" },
  execute_program: {
    kind: "passthrough",
    specLabel: "clawql-program",
    notes: "nested execute; proposals deferred",
  },
  memory_sync: { kind: "write", specLabel: "clawql-memory" },

  // Memory — IFC still gates untrusted→vault; first-party clawql-* may flow in.
  // Kind is **write** (not destructive): agents must be able to persist lessons
  // after recall/settings/skills without a mandate park on every note.
  memory_ingest: {
    kind: "write",
    specLabel: "clawql-memory",
    notes: "vault write — session IFC; no mandate park (not a C19 rule rewrite)",
  },
  memory_edit: {
    kind: "write",
    specLabel: "clawql-memory",
    notes: "vault string-replace — session IFC; policy paths refused (C19); no mandate park",
  },
  memory_recall: { kind: "read", specLabel: "clawql-memory" },
  read_around: { kind: "read", specLabel: "clawql-memory" },

  // Automation
  schedule: { kind: "destructive", specLabel: "clawql-automation" },
  notify: { kind: "destructive", specLabel: "clawql-automation" },
  workflow: { kind: "destructive", specLabel: "clawql-automation" },
  argocd: { kind: "destructive", specLabel: "clawql-automation" },
  hitl_enqueue_label_studio: { kind: "write", specLabel: "clawql-automation" },

  // Documents / knowledge
  ingest_external_knowledge: {
    kind: "destructive",
    specLabel: "untrusted-external",
    notes: "untrusted ingest → high taint",
  },
  knowledge_search_onyx: { kind: "read", specLabel: "onyx" },
  run_idp_pipeline: { kind: "write", specLabel: "clawql-documents" },
  inspect_pdf: { kind: "read", specLabel: "clawql-documents" },
  convert_document: { kind: "write", specLabel: "clawql-documents" },
  classify_document: { kind: "read", specLabel: "clawql-documents" },
  extract_document: { kind: "read", specLabel: "clawql-documents" },

  // Data / sandbox / web
  data_query: { kind: "read", specLabel: "clawql-data" },
  clawql_sql: { kind: "read", specLabel: "clawql-data" },
  data_ingest: { kind: "destructive", specLabel: "clawql-data" },
  data_status: { kind: "read", specLabel: "clawql-data" },
  sandbox_exec: { kind: "destructive", specLabel: "clawql-sandbox" },
  web_search: { kind: "read", specLabel: "untrusted-web" },
  web_fetch: { kind: "read", specLabel: "untrusted-web" },
  web_screenshot: { kind: "read", specLabel: "untrusted-web" },
  web_interact: { kind: "destructive", specLabel: "untrusted-web" },

  // Ontology
  get_matter: { kind: "read", specLabel: "clawql-ontology" },
  search_matters: { kind: "read", specLabel: "clawql-ontology" },
  list_matters: { kind: "read", specLabel: "clawql-ontology" },
  update_contract_status: { kind: "write", specLabel: "clawql-ontology" },
  adjust_contract_value: { kind: "destructive", specLabel: "clawql-ontology" },

  // Observability
  observability_query_logs: { kind: "read", specLabel: "clawql-observability" },
  observability_query_metrics: { kind: "read", specLabel: "clawql-observability" },
  observability_query_traces: { kind: "read", specLabel: "clawql-observability" },
  observability_health: { kind: "read", specLabel: "clawql-observability" },
  observability_alerts: { kind: "read", specLabel: "clawql-observability" },
  observability_apply_alloy_config: {
    kind: "destructive",
    specLabel: "clawql-observability",
  },

  // Harness / ouroboros
  clawql_think: { kind: "passthrough", specLabel: "clawql-harness" },
  ouroboros_create_seed_from_document: {
    kind: "write",
    specLabel: "clawql-ouroboros",
  },
  ouroboros_run_evolutionary_loop: {
    kind: "destructive",
    specLabel: "clawql-ouroboros",
  },
  ouroboros_get_lineage_status: { kind: "read", specLabel: "clawql-ouroboros" },
  ouroboros_measure_drift: { kind: "read", specLabel: "clawql-ouroboros" },
  ouroboros_propose_seed_revision_from_eval: {
    kind: "write",
    specLabel: "clawql-ouroboros",
  },

  // Network
  network_list_mesh_peers: { kind: "read", specLabel: "clawql-network" },
  network_register_gateway: { kind: "destructive", specLabel: "clawql-network" },
  network_gateway_heartbeat: { kind: "write", specLabel: "clawql-network" },

  // WebMCP draft
  webmcp_draft: { kind: "write", specLabel: "clawql-webmcp" },
  webmcp_draft_review: { kind: "read", specLabel: "clawql-webmcp" },
  webmcp_draft_publish: { kind: "destructive", specLabel: "clawql-webmcp" },
  webmcp_draft_rollback: { kind: "destructive", specLabel: "clawql-webmcp" },

  // ChatGPT extensions (must still go through wrap)
  clawql_settings_read: { kind: "read", specLabel: "clawql-chatgpt" },
  clawql_settings_update: {
    kind: "write",
    specLabel: "clawql-chatgpt",
    requireMandatePark: true,
    notes: "C19 — park when risk enforce is on (agents can't rewrite rules)",
  },
  clawql_mentions_search: { kind: "read", specLabel: "clawql-chatgpt" },
  clawql_evidence: { kind: "read", specLabel: "clawql-chatgpt" },
  clawql_console: { kind: "passthrough", specLabel: "clawql-chatgpt" },
  clawql_open_file: { kind: "read", specLabel: "clawql-chatgpt" },

  // Payments — read/list tools (audit 6.08); mutating tools stay destructive by default.
  payments_cloudflare_handle_resolve: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_directory_resolve: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_directory_list: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_contacts_list: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_contacts_resolve: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_activity: { kind: "read", specLabel: "clawql-payments" },
  payments_credits_request_list: { kind: "read", specLabel: "clawql-payments" },
  execute_batch: {
    kind: "destructive",
    specLabel: "clawql-payments",
    notes: "outbound x402 / financial — parks under risk enforcement (audit 6.02)",
  },
};

/** Labels that count as untrusted for session taint after a successful read. */
export const UNTRUSTED_SPEC_LABELS = new Set([
  "untrusted-web",
  "untrusted-external",
  "untrusted-email",
  "untrusted-ticket",
  "untrusted-doc",
  "untrusted-webhook",
]);

/**
 * Spec labels that participate in the ClawQL first-party IFC family
 * (`source:<label>` may flow among family sinks such as `clawql-memory`).
 *
 * Derived only from {@link NATIVE_TOOL_POLICY} — never from a string prefix —
 * so a custom source named `clawql-*` cannot join the family.
 */
export const NATIVE_FIRST_PARTY_SPEC_LABELS: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  for (const p of Object.values(NATIVE_TOOL_POLICY)) {
    const id = p.specLabel.trim().toLowerCase();
    if (!id || UNTRUSTED_SPEC_LABELS.has(id)) continue;
    // First-party family is ClawQL-owned sinks/tools only (not third-party like onyx).
    if (id === "clawql" || id.startsWith("clawql-")) out.add(id);
  }
  // Do not add clawql-unknown (DD2): unclassified natives stay outside the family;
  // the native-tool enumeration check already flags them.
  return out;
})();

/** True when `specLabel` (without `source:` prefix) is a native first-party id. */
export function isNativeFirstPartySpecLabel(specLabel: string): boolean {
  return NATIVE_FIRST_PARTY_SPEC_LABELS.has(specLabel.trim().toLowerCase());
}

export function resolveNativeToolPolicy(toolName: string): NativeToolPolicy {
  const known = NATIVE_TOOL_POLICY[toolName];
  if (known) return known;
  // Fail closed: unknown native tools are treated as destructive.
  return {
    kind: "destructive",
    specLabel: "clawql-unknown",
    notes: "unclassified native tool — default destructive",
  };
}

export function isExecutePathTool(toolName: string): boolean {
  return EXECUTE_PATH_TOOL_NAMES.has(toolName);
}

/** Marker exported for CI: every wrap must import this module. */
export const NATIVE_TOOL_GOVERNANCE_MODULE_ID = "clawql.native-tool-governance.v1" as const;

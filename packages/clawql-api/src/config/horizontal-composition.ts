/**
 * Horizontal plugin composition from ClawQLInstance / tier — shared by MCP and packages.
 * Authoritative for plugin enablement; `CLAWQL_ENABLE_*` is legacy when instance is unset.
 */

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ClawqlOptionalToolFlags } from "./optional-flags.js";

/** Horizontal tier toggles shared by ClawQLInstance CRD and Layer composition. */
export type ClawQLHorizontalTierSpec = {
  readonly memory?: { readonly enabled?: boolean };
  readonly documents?: {
    readonly enabled?: boolean;
    readonly onyx?: { readonly enabled?: boolean };
    readonly idpPipeline?: { readonly enabled?: boolean };
    readonly idpClassifier?: { readonly enabled?: boolean };
    readonly langextract?: { readonly enabled?: boolean };
    readonly pdfInspector?: { readonly enabled?: boolean };
    readonly anydoc?: { readonly enabled?: boolean };
    readonly coneshare?: { readonly enabled?: boolean };
  };
  readonly automation?: {
    readonly schedule?: { readonly enabled?: boolean };
    readonly notify?: { readonly enabled?: boolean };
    readonly workflow?: { readonly enabled?: boolean };
    readonly argocd?: { readonly enabled?: boolean };
    readonly hitlLabelStudio?: { readonly enabled?: boolean };
  };
  readonly sandbox?: { readonly enabled?: boolean };
  readonly data?: { readonly enabled?: boolean };
  readonly web?: { readonly enabled?: boolean };
  readonly ontology?: {
    readonly enabled?: boolean;
    readonly writes?: { readonly enabled?: boolean };
  };
  readonly ouroboros?: {
    /**
     * (8.0 demotion): maps to `enableOuroborosTools` — gates agent-facing `ouroboros_*` /
     * `clawql_think` MCP tools. Default false. Server-side Ouroboros lifecycle is unaffected.
     */
    readonly enabled?: boolean;
    readonly langfuseEval?: { readonly enabled?: boolean };
  };
  readonly observability?: { readonly enabled?: boolean };
  readonly chatgptExtensions?: { readonly enabled?: boolean };
  /** Supabase Auth provider (`clawql-supabase`) for managed signup. */
  readonly supabase?: { readonly enabled?: boolean };
};

const toggle = z.object({ enabled: z.boolean().optional() }).strict().optional();

/** Loose instance body for flag resolution (providers schema validated elsewhere). */
const instanceBodyForFlagsSchema = z
  .object({
    tier: z.enum(["local", "standard", "enterprise", "regulated"]).optional(),
    memory: toggle,
    documents: z
      .object({
        enabled: z.boolean().optional(),
        onyx: toggle,
        idpPipeline: toggle,
        idpClassifier: toggle,
        langextract: toggle,
        pdfInspector: toggle,
        anydoc: toggle,
        coneshare: toggle,
      })
      .strict()
      .optional(),
    automation: z
      .object({
        schedule: toggle,
        notify: toggle,
        workflow: toggle,
        argocd: toggle,
        hitlLabelStudio: toggle,
      })
      .strict()
      .optional(),
    sandbox: toggle,
    data: toggle,
    web: toggle,
    ontology: z
      .object({
        enabled: z.boolean().optional(),
        writes: toggle,
      })
      .strict()
      .optional(),
    ouroboros: z
      .object({
        enabled: z.boolean().optional(),
        langfuseEval: toggle,
      })
      .strict()
      .optional(),
    observability: toggle,
    chatgptExtensions: toggle,
    supabase: toggle,
  })
  .passthrough();

type InstanceBodyForFlags = z.infer<typeof instanceBodyForFlagsSchema>;

const TIER_PRESET_HORIZONTAL: Record<
  "local" | "standard" | "enterprise" | "regulated",
  ClawQLHorizontalTierSpec
> = {
  local: {
    memory: { enabled: true },
    documents: { enabled: false },
    automation: {
      schedule: { enabled: false },
      notify: { enabled: false },
      workflow: { enabled: false },
      argocd: { enabled: false },
      hitlLabelStudio: { enabled: false },
    },
    sandbox: { enabled: false },
    data: { enabled: false },
    ouroboros: { enabled: false },
  },
  standard: {
    memory: { enabled: true },
    documents: { enabled: true, onyx: { enabled: false } },
    automation: {
      schedule: { enabled: false },
      notify: { enabled: false },
      workflow: { enabled: false },
      argocd: { enabled: false },
      hitlLabelStudio: { enabled: false },
    },
    sandbox: { enabled: false },
    data: { enabled: false },
    ouroboros: { enabled: false },
  },
  enterprise: {
    memory: { enabled: true },
    documents: {
      enabled: true,
      onyx: { enabled: true },
      idpPipeline: { enabled: true },
      idpClassifier: { enabled: false },
      langextract: { enabled: false },
    },
    automation: {
      schedule: { enabled: true },
      notify: { enabled: true },
      workflow: { enabled: true },
      argocd: { enabled: false },
      hitlLabelStudio: { enabled: false },
    },
    sandbox: { enabled: false },
    data: { enabled: false },
    ouroboros: { enabled: false },
  },
  /**
   * Regulated profile: enterprise horizontal defaults plus process WORM (host refuses
   * CLAWQL_WORM_ENABLED=0 / memory backends). Env composition lives in
   * `src/composition/regulated-profile.ts` (Panguard fail-closed, parked destructive
   * writes, session IFC/taint; refuses ALLOW_NO_ENFORCEMENT and the Cloudflare bridge).
   */
  regulated: {
    memory: { enabled: true },
    documents: {
      enabled: true,
      onyx: { enabled: true },
      idpPipeline: { enabled: true },
      idpClassifier: { enabled: false },
      langextract: { enabled: false },
    },
    automation: {
      schedule: { enabled: true },
      notify: { enabled: true },
      workflow: { enabled: true },
      argocd: { enabled: false },
      hitlLabelStudio: { enabled: false },
    },
    /** Local backends only under regulated (bridge refused at selection). */
    sandbox: { enabled: true },
    data: { enabled: false },
    ouroboros: { enabled: false },
  },
};

function tierEnabled(
  section: { readonly enabled?: boolean } | undefined,
  fallback: boolean
): boolean {
  return section?.enabled ?? fallback;
}

/**
 * Maps a CRD-style horizontal tier spec onto {@link ClawqlOptionalToolFlags}.
 * Unspecified sections inherit from `defaults` (or a safe baseline when omitted).
 */
export function optionalFlagsFromHorizontalTierSpec(
  spec: ClawQLHorizontalTierSpec,
  defaults?: ClawqlOptionalToolFlags
): ClawqlOptionalToolFlags {
  const d: ClawqlOptionalToolFlags = defaults ?? {
    enableGrpc: false,
    enableGrpcReflection: false,
    externalIngestPreview: false,
    enableMemory: true,
    enableDocuments: true,
    enableSchedule: false,
    enableNotify: false,
    enableWorkflow: false,
    enableArgoCd: false,
    enableOnyxKnowledge: false,
    enableSandbox: false,
    enableData: false,
    enableClawqlSqlAlias: false,
    enableWeb: false,
    enableOntology: false,
    enableOntologyWrites: false,
    enableHitlLabelStudio: false,
    enableConeshare: false,
    enableIdpPipeline: false,
    enableIdpClassifier: false,
    enableLangextract: false,
    enablePdfInspector: false,
    enableAnydoc: false,
    enableLangfuseEval: false,
    enableOuroborosTools: false,
    enableObservability: false,
    enableChatgptExtensions: true,
    enableGoogle: false,
    enableCloudflare: true,
    enableAws: false,
    enableSupabase: false,
  };
  return {
    ...d,
    enableMemory: tierEnabled(spec.memory, d.enableMemory),
    enableDocuments: tierEnabled(spec.documents, d.enableDocuments),
    enableOnyxKnowledge: tierEnabled(spec.documents?.onyx, d.enableOnyxKnowledge),
    enableIdpPipeline: tierEnabled(spec.documents?.idpPipeline, d.enableIdpPipeline),
    enableIdpClassifier: tierEnabled(spec.documents?.idpClassifier, d.enableIdpClassifier),
    enableLangextract: tierEnabled(spec.documents?.langextract, d.enableLangextract),
    enablePdfInspector: tierEnabled(spec.documents?.pdfInspector, d.enablePdfInspector),
    enableAnydoc: tierEnabled(spec.documents?.anydoc, d.enableAnydoc),
    enableConeshare: tierEnabled(spec.documents?.coneshare, d.enableConeshare),
    enableSchedule: tierEnabled(spec.automation?.schedule, d.enableSchedule),
    enableNotify: tierEnabled(spec.automation?.notify, d.enableNotify),
    enableWorkflow: tierEnabled(spec.automation?.workflow, d.enableWorkflow),
    enableArgoCd: tierEnabled(spec.automation?.argocd, d.enableArgoCd),
    enableHitlLabelStudio: tierEnabled(spec.automation?.hitlLabelStudio, d.enableHitlLabelStudio),
    enableSandbox: tierEnabled(spec.sandbox, d.enableSandbox),
    enableData: tierEnabled(spec.data, d.enableData),
    enableWeb: tierEnabled(spec.web, d.enableWeb),
    enableOntology: tierEnabled(spec.ontology, d.enableOntology),
    enableOntologyWrites: tierEnabled(spec.ontology?.writes, d.enableOntologyWrites),
    enableLangfuseEval: tierEnabled(spec.ouroboros?.langfuseEval, d.enableLangfuseEval),
    enableOuroborosTools: tierEnabled(spec.ouroboros, d.enableOuroborosTools),
    enableObservability: tierEnabled(spec.observability, d.enableObservability),
    enableChatgptExtensions: tierEnabled(spec.chatgptExtensions, d.enableChatgptExtensions),
    enableSupabase: tierEnabled(spec.supabase, d.enableSupabase),
  };
}

function mergeToggle(
  base: { enabled?: boolean } | undefined,
  override: { enabled?: boolean } | undefined
): { enabled?: boolean } | undefined {
  if (!base && !override) return undefined;
  return { ...base, ...override };
}

function mergeHorizontal(
  base: ClawQLHorizontalTierSpec,
  override: InstanceBodyForFlags
): ClawQLHorizontalTierSpec {
  return {
    memory: mergeToggle(base.memory, override.memory),
    documents: {
      ...base.documents,
      ...override.documents,
      onyx: mergeToggle(base.documents?.onyx, override.documents?.onyx),
      idpPipeline: mergeToggle(base.documents?.idpPipeline, override.documents?.idpPipeline),
      idpClassifier: mergeToggle(base.documents?.idpClassifier, override.documents?.idpClassifier),
      langextract: mergeToggle(base.documents?.langextract, override.documents?.langextract),
      pdfInspector: mergeToggle(base.documents?.pdfInspector, override.documents?.pdfInspector),
      anydoc: mergeToggle(base.documents?.anydoc, override.documents?.anydoc),
      coneshare: mergeToggle(base.documents?.coneshare, override.documents?.coneshare),
    },
    automation: {
      ...base.automation,
      ...override.automation,
      schedule: mergeToggle(base.automation?.schedule, override.automation?.schedule),
      notify: mergeToggle(base.automation?.notify, override.automation?.notify),
      workflow: mergeToggle(base.automation?.workflow, override.automation?.workflow),
      argocd: mergeToggle(base.automation?.argocd, override.automation?.argocd),
      hitlLabelStudio: mergeToggle(
        base.automation?.hitlLabelStudio,
        override.automation?.hitlLabelStudio
      ),
    },
    sandbox: mergeToggle(base.sandbox, override.sandbox),
    data: mergeToggle(base.data, override.data),
    web: mergeToggle(base.web, override.web),
    ontology: {
      ...base.ontology,
      ...override.ontology,
      writes: mergeToggle(base.ontology?.writes, override.ontology?.writes),
    },
    ouroboros: {
      ...base.ouroboros,
      ...override.ouroboros,
      langfuseEval: mergeToggle(base.ouroboros?.langfuseEval, override.ouroboros?.langfuseEval),
    },
    observability: mergeToggle(base.observability, override.observability),
    chatgptExtensions: mergeToggle(base.chatgptExtensions, override.chatgptExtensions),
    supabase: mergeToggle(base.supabase, override.supabase),
  };
}

function parseInstanceDocument(raw: unknown): InstanceBodyForFlags | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const root = raw as Record<string, unknown>;
  const body =
    root.spec && typeof root.spec === "object" && !Array.isArray(root.spec) ? root.spec : root;
  const parsed = instanceBodyForFlagsSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/** Load instance body for composition when `CLAWQL_INSTANCE_SPEC` / `_FILE` is set. */
export function readInstanceBodyForFlagsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): InstanceBodyForFlags | undefined {
  const inline = env.CLAWQL_INSTANCE_SPEC?.trim();
  if (inline) {
    try {
      return parseInstanceDocument(JSON.parse(inline) as unknown);
    } catch {
      return undefined;
    }
  }
  const filePath = env.CLAWQL_INSTANCE_SPEC_FILE?.trim();
  if (!filePath) return undefined;
  try {
    const text = readFileSync(filePath, "utf8").trim();
    const parsed = text.startsWith("{") ? JSON.parse(text) : parseYaml(text);
    return parseInstanceDocument(parsed);
  } catch {
    return undefined;
  }
}

function transportFromEnv(
  env: NodeJS.ProcessEnv
): Pick<
  ClawqlOptionalToolFlags,
  | "enableGrpc"
  | "enableGrpcReflection"
  | "externalIngestPreview"
  | "enableClawqlSqlAlias"
  | "enableOuroborosTools"
> {
  const t = (v: string | undefined) => {
    const s = v?.trim().toLowerCase();
    return s === "1" || s === "true" || s === "yes";
  };
  return {
    enableGrpc: t(env.ENABLE_GRPC),
    enableGrpcReflection: t(env.ENABLE_GRPC_REFLECTION),
    externalIngestPreview: env.CLAWQL_EXTERNAL_INGEST?.trim() === "1",
    enableClawqlSqlAlias: t(env.CLAWQL_ENABLE_CLAWQL_SQL_ALIAS),
    // (8.0 demotion) CLAWQL_ENABLE_OUROBOROS_TOOLS=1 opts in regardless of instance/tier config —
    // instance/tier ouroboros.enabled: true is OR'd in below as the config-authoritative path.
    // Hosted multi-tenant mode refuses Ouroboros because clawql_ouroboros_events lacks org_id.
    enableOuroborosTools:
      !t(env.CLAWQL_MANAGED_MULTI_TENANT) && t(env.CLAWQL_ENABLE_OUROBOROS_TOOLS),
  };
}

function tierFromEnv(env: NodeJS.ProcessEnv): "local" | "standard" | "enterprise" | "regulated" {
  const raw = env.CLAWQL_TIER?.trim().toLowerCase();
  if (raw === "local" || raw === "standard" || raw === "enterprise" || raw === "regulated") {
    return raw;
  }
  return "standard";
}

/**
 * Resolve plugin composition flags.
 *
 * Precedence:
 * 1. `CLAWQL_INSTANCE_SPEC` / `CLAWQL_INSTANCE_SPEC_FILE` (+ tier preset fill)
 * 2. Else `CLAWQL_TIER` preset
 * 3. Else `legacyEnvFlags` (CLAWQL_ENABLE_* path) or `baseDefaults`
 *
 * Transport (`ENABLE_GRPC`) always comes from env.
 */
export function resolveCompositionFlagsFromEnv(
  env: NodeJS.ProcessEnv,
  baseDefaults: ClawqlOptionalToolFlags,
  legacyEnvFlags?: ClawqlOptionalToolFlags
): ClawqlOptionalToolFlags {
  const transport = transportFromEnv(env);
  const providerStack = {
    enableGoogle: false,
    enableAws: false,
    enableCloudflare: true,
  } as const;

  // CLAWQL_ENABLE_OUROBOROS_TOOLS=1 is a global opt-in that ORs on top of the resolved
  // instance/tier/legacy flags — it must never turn an instance-enabled flag back off.
  // In hosted multi-tenant mode, Ouroboros tools stay disabled because clawql_ouroboros_events
  // is not tenant-isolated.
  const hostedMultiTenant = ["1", "true", "yes", "on"].includes(
    (env.CLAWQL_MANAGED_MULTI_TENANT ?? "").trim().toLowerCase()
  );
  const orInOuroborosToolsOverride = (
    resolved: ClawqlOptionalToolFlags
  ): ClawqlOptionalToolFlags => ({
    ...resolved,
    ...transport,
    enableOuroborosTools:
      !hostedMultiTenant && (resolved.enableOuroborosTools || transport.enableOuroborosTools),
  });

  const instance = readInstanceBodyForFlagsFromEnv(env);
  if (instance) {
    const tier = instance.tier ?? tierFromEnv(env);
    const merged = mergeHorizontal(TIER_PRESET_HORIZONTAL[tier], instance);
    return {
      ...orInOuroborosToolsOverride(optionalFlagsFromHorizontalTierSpec(merged, baseDefaults)),
      ...providerStack,
    };
  }

  if (env.CLAWQL_TIER?.trim()) {
    const tier = tierFromEnv(env);
    return {
      ...orInOuroborosToolsOverride(
        optionalFlagsFromHorizontalTierSpec(TIER_PRESET_HORIZONTAL[tier], baseDefaults)
      ),
      ...providerStack,
    };
  }

  if (legacyEnvFlags) {
    return {
      ...orInOuroborosToolsOverride(legacyEnvFlags),
      ...providerStack,
    };
  }

  return {
    ...baseDefaults,
    ...transport,
    ...providerStack,
  };
}

/**
 * IDP document pipeline recipes — operationId sequences for agents and clawql-documents.
 * Native archive hops run in-process. Remaining hops map to bundled MCP `execute` calls.
 */

export type IdpPipelineStage =
  | "archive"
  | "nextcloud"
  | "docling"
  | "tika"
  | "gotenberg"
  | "stirling"
  | "paperless"
  | "onyx"
  | "coneshare";

export type IdpPipelineStep = {
  stage: IdpPipelineStage;
  operationId: string;
  label: string;
  /** Suggested execute args shape (agent fills paths/ids). */
  argsTemplate?: Record<string, unknown>;
};

/**
 * Default multi-hop IDP flow: native archive intake → Docling → native archive store → Onyx → Coneshare.
 *
 * Paperless and Nextcloud are **out of the default recipe** (copyleft; not shipped). Their stages remain
 * available for a custom `pipeline` override when an operator runs those services themselves.
 *
 * Tika / Gotenberg / Stirling stay **opt-in only** as of 8.0.
 */
export const DEFAULT_IDP_PIPELINE: IdpPipelineStep[] = [
  {
    stage: "archive",
    operationId: "archive::archive_read_inbox",
    label: "Read inbox from native archive",
    argsTemplate: {
      document_path: "${document_path}",
      pdf_base64: "${pdf_base64}",
    },
  },
  {
    stage: "docling",
    operationId: "docling::docling_convert_source",
    label: "Layout parse (Docling)",
    argsTemplate: {
      sources: [
        {
          kind: "file",
          base64_string: "${pdf_base64}",
          filename: "${document_filename}",
        },
      ],
      options: {
        to_formats: ["md", "json"],
        do_ocr: true,
        do_table_structure: true,
      },
    },
  },
  {
    stage: "archive",
    operationId: "archive::archive_store",
    label: "Store original and extracted text",
    argsTemplate: {
      document_path: "${document_path}",
      pdf_base64: "${pdf_base64}",
      extracted_text: "${document_text}",
    },
  },
  {
    stage: "onyx",
    operationId: "onyx::upsert_ingestion_doc",
    label: "Index (Onyx)",
    argsTemplate: {
      document: {
        id: "${document_path}",
        semantic_identifier: "${document_filename}",
        metadata: {},
        sections: [{ text: "${document_text}" }],
        source: "ingestion_api",
      },
    },
  },
  {
    stage: "coneshare",
    operationId: "coneshare::coneshare_datarooms_create",
    label: "Create Coneshare data room",
  },
  {
    stage: "coneshare",
    operationId: "coneshare::coneshare_share_links_create",
    label: "Create secure share link",
  },
];

/** Dashboard-compatible step labels from pipeline definition. */
export function pipelineStepsForDashboard(
  steps: IdpPipelineStep[],
  completedThrough: number
): Array<{ label: string; state: "done" | "active" | "pending" }> {
  return steps.map((s, i) => ({
    label: s.label,
    state: i < completedThrough ? "done" : i === completedThrough ? "active" : "pending",
  }));
}

/** Map execute operationId prefix → pipeline stage (for bridge enrichment). */
export function idpStageFromOperationId(operationId: string): IdpPipelineStage | null {
  const bare = operationId.includes("::") ? operationId.split("::")[0] : operationId.split("_")[0];
  const stage = bare?.toLowerCase();
  if (
    stage === "archive" ||
    stage === "nextcloud" ||
    stage === "docling" ||
    stage === "tika" ||
    stage === "gotenberg" ||
    stage === "stirling" ||
    stage === "paperless" ||
    stage === "onyx" ||
    stage === "coneshare"
  ) {
    return stage;
  }
  return null;
}

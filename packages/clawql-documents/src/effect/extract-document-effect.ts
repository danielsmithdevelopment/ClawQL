/**
 * Native Effect.gen staging for extract_document:
 * resolve LangExtract URL → heuristic (sync) | HTTP POST → parse.
 * No nested {@link runDocumentsEffect} / single-shot tryPromise wrapper.
 */

import {
  decideDocumentRelease,
  DOCUMENT_UPLOAD_LABEL,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { Effect } from "effect";
import {
  heuristicExtract,
  parseLangextractHttpResponse,
  postLangextractHttpEffect,
  type ExtractDocumentInput,
  type ExtractDocumentResult,
} from "../langextract/extract-document.js";
import {
  assertLangextractBackendAllowed,
  langextractBaseUrl,
  resolveLangextractBackend,
} from "../langextract/env.js";
import { stampDocumentToolResultEffect } from "../document-tool-labels.js";
import { documentToolHostAllowed } from "../document-internal-hosts.js";
import { DocumentsError } from "./documents-errors.js";

/**
 * Extract pipeline as Effect.gen.
 * Remote fetch via {@link postLangextractHttpEffect}; heuristic + parse are sync.
 */
function stampExtractResult(
  result: ExtractDocumentResult,
  input: ExtractDocumentInput
): Effect.Effect<ExtractDocumentResult, DocumentsError> {
  return stampDocumentToolResultEffect(result, input.text).pipe(
    Effect.mapError(
      (cause) =>
        new DocumentsError({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        })
    )
  );
}

export function executeExtractDocumentEffect(
  input: ExtractDocumentInput
): Effect.Effect<ExtractDocumentResult, DocumentsError> {
  return Effect.gen(function* () {
    const baseUrl = langextractBaseUrl();
    if (!baseUrl) {
      return yield* stampExtractResult(heuristicExtract(input), input);
    }
    const backend = resolveLangextractBackend(input.backend);
    const { getMcpRequestContext } = yield* Effect.promise(() => import("clawql-core"));
    const ctx = getMcpRequestContext();
    const orgId = ctx?.orgId ?? ctx?.tenantId;
    if (!documentToolHostAllowed(baseUrl)) {
      return {
        ok: false,
        error:
          "Document reading refuses a LangExtract host that is not local or listed in CLAWQL_DOCUMENT_INTERNAL_HOSTS.",
      };
    }
    try {
      assertLangextractBackendAllowed(backend);
    } catch (cause) {
      const policy = yield* loadDocumentDataPolicyEffect({ orgId });
      decideDocumentRelease({
        policy,
        labels: [DOCUMENT_UPLOAD_LABEL],
        isDocument: true,
        destination: { kind: "third-party", provider: backend },
      });
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
    const policy = yield* loadDocumentDataPolicyEffect({ orgId });
    const decision = decideDocumentRelease({
      policy,
      labels: [DOCUMENT_UPLOAD_LABEL],
      isDocument: true,
      destination: { kind: "org-computer" },
    });
    if (!decision.release) {
      return {
        ok: false,
        error:
          "Document reading refuses a remote LangExtract backend; use a local backend (ollama/local).",
      };
    }
    const response = yield* postLangextractHttpEffect(input, baseUrl).pipe(
      Effect.mapError(
        (cause) =>
          new DocumentsError({
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          })
      )
    );
    return yield* stampExtractResult(parseLangextractHttpResponse(response), input);
  });
}

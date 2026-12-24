/**
 * Native Effect.gen staging for extract_document:
 * resolve LangExtract URL → heuristic (sync) | HTTP POST → parse.
 * No nested {@link runDocumentsEffect} / single-shot tryPromise wrapper.
 */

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
import { DocumentsError } from "./documents-errors.js";

/**
 * Extract pipeline as Effect.gen.
 * Remote fetch via {@link postLangextractHttpEffect}; heuristic + parse are sync.
 */
export function executeExtractDocumentEffect(
  input: ExtractDocumentInput
): Effect.Effect<ExtractDocumentResult, DocumentsError> {
  return Effect.gen(function* () {
    const baseUrl = langextractBaseUrl();
    if (!baseUrl) {
      return heuristicExtract(input);
    }
    try {
      assertLangextractBackendAllowed(resolveLangextractBackend(input.backend));
    } catch (cause) {
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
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
    return parseLangextractHttpResponse(response);
  });
}

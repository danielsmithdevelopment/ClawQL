/**
 * Native Effect.gen staging for classify_document:
 * resolve classifier URL → heuristic (sync) | HTTP POST → parse.
 * No nested {@link runDocumentsEffect} / single-shot tryPromise wrapper.
 */

import {
  decideDocumentRelease,
  DOCUMENT_UPLOAD_LABEL,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { Effect } from "effect";
import {
  heuristicClassify,
  parseClassifierHttpResponse,
  postClassifierHttpEffect,
  type ClassifyDocumentInput,
  type ClassifyDocumentResult,
} from "../classify/classify-document.js";
import { classifierBaseUrl } from "../classify/env.js";
import { DocumentsError } from "./documents-errors.js";

function classifierHostIsLocal(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Classify pipeline as Effect.gen.
 * Remote fetch via {@link postClassifierHttpEffect}; heuristic + parse are sync.
 */
export function executeClassifyDocumentEffect(
  input: ClassifyDocumentInput
): Effect.Effect<ClassifyDocumentResult, DocumentsError> {
  return Effect.gen(function* () {
    const baseUrl = classifierBaseUrl();
    if (!baseUrl) {
      return heuristicClassify(input);
    }
    const local = classifierHostIsLocal(baseUrl);
    const policy = yield* loadDocumentDataPolicyEffect({});
    const decision = decideDocumentRelease({
      policy,
      labels: [DOCUMENT_UPLOAD_LABEL],
      isDocument: true,
      destination: local ? { kind: "org-computer" } : { kind: "third-party", provider: null },
    });
    if (!local || !decision.release) {
      return {
        ok: false,
        error:
          "Document sorting refuses a remote classifier. CLASSIFIER_BASE_URL must be a local backend.",
      };
    }
    const response = yield* postClassifierHttpEffect(input, baseUrl).pipe(
      Effect.mapError(
        (cause) =>
          new DocumentsError({
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          })
      )
    );
    return parseClassifierHttpResponse(input, response);
  });
}

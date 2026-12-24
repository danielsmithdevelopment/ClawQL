/**
 * Hosted Agent Chat cannot reach a private tailnet name. After a browser
 * verify, local turns complete in the joined browser or phone and the reply
 * is journaled here. The hosted server never fetches the node.
 */
import { Effect } from "effect";

import { isLoopbackHostname } from "@/lib/managed/local-inference-url";
import { resolveLocalChatBaseUrlEffect } from "@/lib/managed/live/agent-chat-local";
import {
  LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE,
  loadLocalInferenceEffect,
  localInferenceEndpointWasRemoved,
  registeredLocalInferenceUrl,
} from "@/lib/managed/live/local-inference-store";

export type BrowserLocalCompleteHandoff = {
  readonly url: string;
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
};

const pending = new Map<string, BrowserLocalCompleteHandoff>();

export function rememberBrowserLocalComplete(
  sessionId: string,
  handoff: BrowserLocalCompleteHandoff
): void {
  pending.set(sessionId, handoff);
}

export function takeBrowserLocalComplete(sessionId: string): BrowserLocalCompleteHandoff | null {
  const row = pending.get(sessionId) ?? null;
  pending.delete(sessionId);
  return row;
}

export function resetBrowserLocalCompleteForTests(): void {
  pending.clear();
}

export function isMeshLocalEndpoint(url: string): boolean {
  try {
    return !isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

export const meshLocalHandoffIfVerifiedEffect = (input: {
  readonly orgId: string;
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    if (localInferenceEndpointWasRemoved(stored, env)) {
      return yield* Effect.fail(new Error(LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE));
    }
    const url = registeredLocalInferenceUrl(stored);
    if (!url || !isMeshLocalEndpoint(url)) return null;
    if (stored.phoneVerify?.status !== "ok" && stored.lastVerify?.status !== "ok") return null;
    const resolved = yield* resolveLocalChatBaseUrlEffect({ env, orgId: input.orgId });
    return {
      url: resolved.base,
      model: input.model,
      messages: input.messages,
    };
  });

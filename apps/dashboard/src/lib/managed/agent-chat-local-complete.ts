/**
 * Finish a mesh local turn in the joined browser. The hosted console never
 * fetches the private node. One tab claims the handoff before answering.
 */
import { browserVerifyRegisteredEndpoint } from "@/lib/managed/live/local-inference-browser-check";
import { diagnoseLocalInferenceVerify } from "@/lib/managed/live/local-inference-diagnostics";
import {
  claimManagedAgentChatLocalComplete,
  recordManagedAgentChatLocalFailure,
  recordManagedAgentChatLocalReply,
  type ManagedAgentChatSession,
} from "@/lib/managed/client";

export type BrowserLocalCompleteHandoff = {
  readonly url: string;
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
};

const CLAIM_STORAGE_PREFIX = "clawql.agentChat.localClaim.";

export function browserLocalCompleteClaimId(sessionId: string): string {
  const key = `${CLAIM_STORAGE_PREFIX}${sessionId}`;
  try {
    const existing = sessionStorage.getItem(key)?.trim();
    if (existing) return existing;
    const next =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `claim_${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}`;
    sessionStorage.setItem(key, next);
    return next;
  } catch {
    return `claim_${sessionId}`;
  }
}

export async function completeBrowserLocalHandoff(input: {
  readonly sessionId: string;
  readonly handoff: BrowserLocalCompleteHandoff;
  readonly claimId?: string;
}): Promise<
  | { readonly skipped: true }
  | { readonly skipped: false; readonly session: ManagedAgentChatSession }
> {
  const claimId = input.claimId?.trim() || browserLocalCompleteClaimId(input.sessionId);
  const claimed = await claimManagedAgentChatLocalComplete({
    sessionId: input.sessionId,
    claimId,
  });
  if (!claimed.browserComplete) {
    return { skipped: true };
  }
  const handoff = claimed.browserComplete;
  try {
    const completion = await fetch(new URL("/v1/chat/completions", handoff.url).toString(), {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: handoff.model,
        messages: handoff.messages,
      }),
    });
    const payload = (await completion.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
    } | null;
    const reply = payload?.choices?.[0]?.message?.content?.trim() ?? "";
    if (!completion.ok || !reply) {
      throw new Error(
        completion.ok
          ? "Local turn: the endpoint answered, but the model returned no text. The checkpoint may still be loading. Wait for the load to finish, then send again."
          : `Local turn: the endpoint returned HTTP ${completion.status}. Confirm the selected model is loaded, then send again.`
      );
    }
    const recorded = await recordManagedAgentChatLocalReply({
      sessionId: input.sessionId,
      reply,
    });
    return { skipped: false, session: recorded.session };
  } catch (cause) {
    const report = await browserVerifyRegisteredEndpoint({
      httpsUrl: handoff.url,
      model: handoff.model,
    });
    const diagnosis = diagnoseLocalInferenceVerify({
      registeredUrl: handoff.url,
      certTier: null,
      healthOk: report.healthOk,
      healthStatus: report.healthStatus,
      completionOk: report.completionOk,
      completionChars: report.completionChars,
      completionTimedOut: report.completionTimedOut,
      browserError: report.browserError ?? (cause instanceof Error ? cause.message : String(cause)),
      mixedContent: report.mixedContent,
      corsBlocked: report.corsBlocked,
      endpointIsHttp: report.endpointIsHttp,
      pageIsHttps: report.pageIsHttps,
      memoryBytes: null,
      memoryFloorGb: null,
      previouslyWorked: true,
      platform: typeof navigator === "undefined" ? "" : navigator.platform,
      tlsOrDnsFailed: report.tlsOrDnsFailed,
    });
    const reason =
      cause instanceof Error && cause.message.startsWith("Local turn:")
        ? cause.message
        : `${diagnosis.detail} Remedy: ${diagnosis.remedy}`;
    const recorded = await recordManagedAgentChatLocalFailure({
      sessionId: input.sessionId,
      reason,
    });
    throw Object.assign(new Error(reason), { session: recorded.session });
  }
}

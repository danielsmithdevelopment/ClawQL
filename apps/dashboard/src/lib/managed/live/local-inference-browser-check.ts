/**
 * Joined-browser completion check. Mixed content is decided from the URL
 * before any request. A no-cors probe separates CORS from DNS/TLS/network.
 * The hosted console never runs this check.
 */

export type BrowserLocalInferenceCheck = {
  healthOk: boolean;
  healthStatus: number | null;
  completionOk: boolean;
  completionChars: number;
  completionTimedOut: boolean;
  browserError: string | null;
  mixedContent: boolean;
  corsBlocked: boolean;
  endpointIsHttp: boolean;
  pageIsHttps: boolean;
  tlsOrDnsFailed: boolean;
  endpointReached: boolean;
};

function completionText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first || typeof first !== "object") return "";
  const content = (first as { message?: { content?: unknown } }).message?.content;
  return typeof content === "string" ? content.trim() : "";
}

async function endpointReachedWithoutCors(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    await fetch(url, { method: "GET", mode: "no-cors", signal });
    return true;
  } catch {
    return false;
  }
}

export async function browserVerifyRegisteredEndpoint(input: {
  httpsUrl: string;
  model: string | null;
}): Promise<BrowserLocalInferenceCheck> {
  const pageIsHttps = window.location.protocol === "https:";
  let endpointIsHttp = false;
  try {
    endpointIsHttp = new URL(input.httpsUrl).protocol === "http:";
  } catch {
    endpointIsHttp = false;
  }
  const mixedContent = pageIsHttps && endpointIsHttp;
  if (mixedContent) {
    return {
      healthOk: false,
      healthStatus: null,
      completionOk: false,
      completionChars: 0,
      completionTimedOut: false,
      browserError: null,
      mixedContent: true,
      corsBlocked: false,
      endpointIsHttp: true,
      pageIsHttps,
      tlsOrDnsFailed: false,
      endpointReached: false,
    };
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 20_000);
  let healthOk = false;
  let healthStatus: number | null = null;
  let completionOk = false;
  let completionChars = 0;
  let completionTimedOut = false;
  let browserError: string | null = null;
  let corsBlocked = false;
  let tlsOrDnsFailed = false;
  let endpointReached = false;

  const healthUrl = new URL("/healthz", input.httpsUrl).toString();
  try {
    const health = await fetch(healthUrl, {
      method: "GET",
      mode: "cors",
      signal: controller.signal,
    });
    endpointReached = true;
    healthStatus = health.status;
    healthOk = health.ok;
    if (!healthOk) {
      const tags = await fetch(new URL("/api/tags", input.httpsUrl).toString(), {
        method: "GET",
        mode: "cors",
        signal: controller.signal,
      }).catch(() => null);
      if (tags?.ok) {
        healthOk = true;
        healthStatus = tags.status;
      }
    }
  } catch (error) {
    browserError = error instanceof Error ? error.message : String(error);
    const reached = await endpointReachedWithoutCors(healthUrl, controller.signal);
    endpointReached = reached;
    if (reached) {
      corsBlocked = true;
    } else if (!controller.signal.aborted) {
      tlsOrDnsFailed = true;
    }
  }

  if (healthOk) {
    try {
      const completion = await fetch(new URL("/v1/chat/completions", input.httpsUrl).toString(), {
        method: "POST",
        mode: "cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model || "qwen4-35b-a3b",
          messages: [{ role: "user", content: "Reply with the single word pong." }],
          max_tokens: 8,
        }),
        signal: controller.signal,
      });
      const body = (await completion.json().catch(() => null)) as unknown;
      const text = completionText(body);
      completionChars = text.length;
      completionOk = completion.ok && completionChars > 0;
      if (!completionOk && completion.status === 404) {
        const ollama = await fetch(new URL("/api/chat", input.httpsUrl).toString(), {
          method: "POST",
          mode: "cors",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: (input.model || "qwen2.5:3b").replace(/^ollama\//, ""),
            messages: [{ role: "user", content: "Reply with the single word pong." }],
            stream: false,
          }),
          signal: controller.signal,
        });
        const ollamaBody = (await ollama.json().catch(() => null)) as {
          message?: { content?: unknown };
        } | null;
        const ollamaText =
          typeof ollamaBody?.message?.content === "string"
            ? ollamaBody.message.content.trim()
            : "";
        completionChars = ollamaText.length;
        completionOk = ollama.ok && completionChars > 0;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        completionTimedOut = true;
      }
      browserError = error instanceof Error ? error.message : String(error);
      if (!mixedContent && !corsBlocked) {
        const reached = await endpointReachedWithoutCors(healthUrl, controller.signal);
        if (reached) corsBlocked = true;
      }
    }
  }

  window.clearTimeout(timer);
  if (controller.signal.aborted && !completionOk) {
    completionTimedOut = true;
  }

  return {
    healthOk,
    healthStatus,
    completionOk,
    completionChars,
    completionTimedOut,
    browserError,
    mixedContent,
    corsBlocked,
    endpointIsHttp,
    pageIsHttps,
    tlsOrDnsFailed,
    endpointReached,
  };
}

export function reporterFromThisBrowser(): "desktop" | "phone" {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|Android|Mobile/i.test(ua)) return "phone";
  return "desktop";
}

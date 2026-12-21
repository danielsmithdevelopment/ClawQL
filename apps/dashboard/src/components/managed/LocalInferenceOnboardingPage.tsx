"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import { Button } from "@/components/ui/button";
import {
  detectManagedLocalInference,
  fetchManagedLocalInference,
  installManagedLocalInference,
  meshManagedLocalInference,
  pwaManagedLocalInference,
  registerManagedLocalInference,
  verifyManagedLocalInference,
  type ManagedLocalInferenceState,
} from "@/lib/managed/client";

type GpuInfoLike = {
  description?: string;
  device?: string;
  vendor?: string;
};

async function collectBrowserHardwareReport(): Promise<{
  memoryBytes: number | null;
  cpuCount: number | null;
  platform: string | null;
  gpuModel: string | null;
  webgpu: boolean | null;
}> {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    gpu?: { requestAdapter: () => Promise<{ info?: GpuInfoLike } | null> };
  };
  const memoryBytes =
    typeof nav.deviceMemory === "number" && Number.isFinite(nav.deviceMemory)
      ? nav.deviceMemory * 1024 * 1024 * 1024
      : null;
  let webgpu: boolean | null = null;
  let gpuModel: string | null = null;
  if (nav.gpu) {
    try {
      const adapter = await nav.gpu.requestAdapter();
      webgpu = Boolean(adapter);
      const info = adapter?.info;
      const reported = info?.description?.trim() || info?.device?.trim() || "";
      gpuModel = reported || null;
    } catch {
      webgpu = false;
    }
  }
  return {
    memoryBytes,
    cpuCount:
      typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    platform: nav.platform || null,
    gpuModel,
    webgpu,
  };
}

function formatMemory(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "not reported";
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10} GB`;
}

function completionText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first || typeof first !== "object") return "";
  const content = (first as { message?: { content?: unknown } }).message?.content;
  return typeof content === "string" ? content.trim() : "";
}

async function browserVerifyRegisteredEndpoint(input: {
  httpsUrl: string;
  model: string | null;
}): Promise<{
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
}> {
  const pageIsHttps = window.location.protocol === "https:";
  let endpointIsHttp = false;
  try {
    endpointIsHttp = new URL(input.httpsUrl).protocol === "http:";
  } catch {
    endpointIsHttp = false;
  }
  const mixedContent = pageIsHttps && endpointIsHttp;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 20_000);
  let healthOk = false;
  let healthStatus: number | null = null;
  let completionOk = false;
  let completionChars = 0;
  let completionTimedOut = false;
  let browserError: string | null = null;
  let corsBlocked = false;

  try {
    const health = await fetch(new URL("/healthz", input.httpsUrl).toString(), {
      method: "GET",
      mode: "cors",
      signal: controller.signal,
    });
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
    if (!mixedContent && /cors/i.test(browserError)) {
      corsBlocked = true;
    }
  }

  if (healthOk) {
    try {
      const completion = await fetch(
        new URL("/v1/chat/completions", input.httpsUrl).toString(),
        {
          method: "POST",
          mode: "cors",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: input.model || "qwen4-35b-a3b",
            messages: [{ role: "user", content: "Reply with the single word pong." }],
            max_tokens: 8,
          }),
          signal: controller.signal,
        },
      );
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
      if (!mixedContent && /cors/i.test(browserError)) {
        corsBlocked = true;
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
  };
}

export function LocalInferenceOnboardingPage() {
  const [state, setState] = useState<ManagedLocalInferenceState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [authKey, setAuthKey] = useState("");
  const [controlPlane, setControlPlane] = useState<"headscale" | "tailscale">("tailscale");
  const [certTier, setCertTier] = useState<"own-domain" | "internal-acme" | "airgap">(
    "own-domain",
  );
  const [loginServer, setLoginServer] = useState("");
  const [httpsUrl, setHttpsUrl] = useState("");
  const [nodeName, setNodeName] = useState("");
  const [meshDetail, setMeshDetail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedLocalInference()
      .then((next) => {
        if (cancelled) return;
        setState(next);
        if (next.httpsUrl) setHttpsUrl(next.httpsUrl);
        if (next.nodeName) setNodeName(next.nodeName);
        if (next.meshControlPlane) setControlPlane(next.meshControlPlane);
        if (next.certTier) setCertTier(next.certTier);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load local inference.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function run(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError(null);
    setDiagnosis(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local inference step failed.");
    } finally {
      setBusy(null);
    }
  }

  const detect = state?.detect ?? null;

  return (
    <PageChrome
      crumbs={["Local inference"]}
      title="Local inference"
      description="Register one HTTPS clawql-inference endpoint for this organization. Verification is done by this browser or a phone on the mesh. The hosted console does not poll a private tailnet name."
      actions={
        <Link href="/agent-chat/setup" className="text-sm text-sky-700 hover:underline">
          Agent Chat setup
        </Link>
      }
    >
      {error ? (
        <p className="mb-3 text-sm text-destructive" data-testid="local-inference-error">
          {error}
        </p>
      ) : null}
      {diagnosis ? (
        <p className="mb-3 text-sm text-amber-800" data-testid="local-inference-diagnosis">
          {diagnosis}
        </p>
      ) : null}

      <div className="grid gap-4">
        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-detect"
        >
          <h2 className="text-sm font-medium">1. Detect machine</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            If this console is on the machine that will serve models, it measures host memory
            and CPU. A hosted console cannot see visitor hardware, so this page reports
            navigator and optional WebGPU instead. GPU model is shown only when reported.
          </p>
          {detect ? (
            <ul className="mt-3 space-y-1 text-sm">
              <li>
                Source:{" "}
                {detect.source === "console-host"
                  ? "measured on this console host"
                  : "browser-reported"}
              </li>
              <li>Memory: {formatMemory(detect.memoryBytes)}</li>
              <li>CPU threads: {detect.cpuCount ?? "not reported"}</li>
              <li>Platform: {detect.platform ?? "not reported"}</li>
              <li>
                GPU:{" "}
                {detect.gpuModel
                  ? detect.gpuModel
                  : detect.webgpu
                    ? "WebGPU adapter present; model was not reported"
                    : "not reported"}
              </li>
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">No probe recorded yet.</p>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null}
            data-testid="local-inference-detect-run"
            onClick={() => {
              void run("detect", async () => {
                const hostLocal = Boolean(state?.hostProbeAvailable);
                const report = hostLocal ? undefined : await collectBrowserHardwareReport();
                const next = await detectManagedLocalInference(report);
                setState((prev) => ({ ...(prev ?? next), ...next }));
              });
            }}
          >
            {busy === "detect" ? "Detecting…" : "Detect machine"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-install"
        >
          <h2 className="text-sm font-medium">2. Install command</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            One command from the probe. Run it on the machine that will serve clawql-inference.
          </p>
          {state?.installCommand ? (
            <pre
              className="mt-3 overflow-x-auto rounded-md bg-slate-50 p-3 font-mono text-xs"
              data-testid="local-inference-install-command"
            >
              {state.installCommand}
            </pre>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              Detect the machine to generate the command.
            </p>
          )}
          {state?.selectedModel ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Selected checkpoint {state.selectedModel}
              {state.memoryFloorGb != null ? ` · memory floor ${state.memoryFloorGb} GB` : ""}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || !detect}
            data-testid="local-inference-install-run"
            onClick={() => {
              void run("install", async () => {
                const next = await installManagedLocalInference(window.location.origin);
                setState((prev) => ({ ...(prev ?? next), ...next }));
              });
            }}
          >
            {busy === "install" ? "Generating…" : "Generate install command"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-mesh"
        >
          <h2 className="text-sm font-medium">3. Mesh and certificate</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Paste a one-time auth key. It is posted only to this console and is not stored.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Control plane
              <select
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={controlPlane}
                onChange={(event) =>
                  setControlPlane(event.target.value as "headscale" | "tailscale")
                }
                data-testid="local-inference-control-plane"
              >
                <option value="tailscale">Hosted Tailscale</option>
                <option value="headscale">Headscale</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Certificate tier
              <select
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={certTier}
                onChange={(event) =>
                  setCertTier(event.target.value as "own-domain" | "internal-acme" | "airgap")
                }
                data-testid="local-inference-cert-tier"
              >
                <option value="own-domain">own-domain</option>
                <option value="internal-acme">internal-acme</option>
                <option value="airgap">airgap</option>
              </select>
            </label>
          </div>
          {controlPlane === "headscale" ? (
            <label className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
              Headscale login server
              <input
                className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
                value={loginServer}
                onChange={(event) => setLoginServer(event.target.value)}
                data-testid="local-inference-login-server"
              />
            </label>
          ) : null}
          <label className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
            One-time auth key
            <input
              type="password"
              autoComplete="off"
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={authKey}
              onChange={(event) => setAuthKey(event.target.value)}
              data-testid="local-inference-auth-key"
            />
          </label>
          {meshDetail ? (
            <p className="mt-2 text-xs text-muted-foreground">{meshDetail}</p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || !authKey.trim()}
            data-testid="local-inference-mesh-run"
            onClick={() => {
              void run("mesh", async () => {
                try {
                  const next = await meshManagedLocalInference({
                    authKey,
                    controlPlane,
                    certTier,
                    loginServer: controlPlane === "headscale" ? loginServer : undefined,
                  });
                  setMeshDetail(next.meshDetail ?? null);
                  setState((prev) => ({ ...(prev ?? next), ...next }));
                } finally {
                  setAuthKey("");
                }
              });
            }}
          >
            {busy === "mesh" ? "Joining…" : "Use auth key"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-register"
        >
          <h2 className="text-sm font-medium">4. Register endpoint</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Paste the node HTTPS name. Hermes and OpenClaw sit behind this one
            clawql-inference URL. They are not Agent Chat coding-agent providers.
          </p>
          <label className="mt-3 flex flex-col gap-1 text-xs text-muted-foreground">
            Node HTTPS URL
            <input
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={httpsUrl}
              onChange={(event) => setHttpsUrl(event.target.value)}
              placeholder="https://gpu-box.tailnet.ts.net"
              data-testid="local-inference-https-url"
            />
          </label>
          <label className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
            Node name
            <input
              className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
              value={nodeName}
              onChange={(event) => setNodeName(event.target.value)}
              data-testid="local-inference-node-name"
            />
          </label>
          {state?.httpsUrl ? (
            <p className="mt-2 text-sm">
              Registered {state.httpsUrl}
              {state.registeredAt ? ` · ${state.registeredAt}` : ""}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || !httpsUrl.trim()}
            data-testid="local-inference-register-run"
            onClick={() => {
              void run("register", async () => {
                const next = await registerManagedLocalInference({
                  httpsUrl,
                  nodeName,
                });
                setState((prev) => ({ ...(prev ?? next), ...next }));
                if (next.nodeName) setNodeName(next.nodeName);
              });
            }}
          >
            {busy === "register" ? "Saving…" : "Register endpoint"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-verify"
        >
          <h2 className="text-sm font-medium">5. Verify</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            This browser fetches the registered endpoint for health and a tiny completion,
            then reports the result. The cloud does not probe the node. Advance only after a
            real completion.
          </p>
          {state?.lastVerify ? (
            <p className="mt-3 text-sm" data-testid="local-inference-last-verify">
              Last verify: {state.lastVerify.status}. {state.lastVerify.detail}
            </p>
          ) : null}
          {diagnosis ? (
            <p className="mt-2 text-sm text-amber-800" data-testid="local-inference-verify-remedy">
              {diagnosis}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || !state?.httpsUrl}
            data-testid="local-inference-verify-run"
            onClick={() => {
              void run("verify", async () => {
                if (!state?.httpsUrl) {
                  throw new Error("Register endpoint: paste the node's HTTPS name before Verify.");
                }
                const report = await browserVerifyRegisteredEndpoint({
                  httpsUrl: state.httpsUrl,
                  model: state.selectedModel,
                });
                const outcome = await verifyManagedLocalInference(report);
                setState((prev) => ({ ...(prev ?? outcome.stored), ...outcome.stored }));
                if (!outcome.advanced) {
                  setDiagnosis(
                    outcome.diagnosis
                      ? `${outcome.diagnosis.detail} Remedy: ${outcome.diagnosis.remedy}`
                      : outcome.stored.lastVerify?.detail ??
                          "Verify: the browser report did not include a successful completion.",
                  );
                }
              });
            }}
          >
            {busy === "verify" ? "Verifying…" : "Verify from this browser"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-pwa"
        >
          <h2 className="text-sm font-medium">6. PWA</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Install this console on a phone. The org endpoint is already registered, so the
            phone does not need a second local-inference setup. Agent Chat stays network-only
            in the service worker.
          </p>
          <p className="mt-3 text-sm">
            Use the browser install control for ClawQL Cloud, or open{" "}
            <Link href="/" className="text-sky-700 hover:underline">
              Home
            </Link>{" "}
            after adding the app to the home screen.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || !state?.httpsUrl}
            data-testid="local-inference-pwa-run"
            onClick={() => {
              void run("pwa", async () => {
                const next = await pwaManagedLocalInference();
                setState((prev) => ({ ...(prev ?? next), ...next }));
              });
            }}
          >
            {busy === "pwa" ? "Saving…" : "Mark PWA step"}
          </Button>
        </section>
      </div>
    </PageChrome>
  );
}

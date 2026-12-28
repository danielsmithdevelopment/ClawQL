"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { Button } from "@/components/ui/button";
import {
  detectManagedLocalInference,
  fetchManagedLocalInference,
  installManagedLocalInference,
  issueManagedLocalInferencePairing,
  meshManagedLocalInference,
  pwaManagedLocalInference,
  registerManagedLocalInference,
  removeManagedLocalInference,
  reportManagedLocalInferenceDevice,
  verifyManagedLocalInference,
  type ManagedLocalInferenceState,
} from "@/lib/managed/client";
import {
  browserVerifyRegisteredEndpoint,
  reporterFromThisBrowser,
} from "@/lib/managed/live/local-inference-browser-check";
import { formatAbsoluteCheckedAt, formatRelativeCheckedAt } from "@/lib/managed/relative-time";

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
    cpuCount: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    platform: nav.platform || null,
    gpuModel,
    webgpu,
  };
}

function formatMemory(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "not reported";
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10} GB`;
}

function sessionLooksAdmin(role: string): boolean {
  return /admin|owner/i.test(role);
}

export function LocalInferenceOnboardingPage() {
  const session = useManagedSession();
  const admin = sessionLooksAdmin(session.role);
  const [state, setState] = useState<ManagedLocalInferenceState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [authKey, setAuthKey] = useState("");
  const [controlPlane, setControlPlane] = useState<"headscale" | "tailscale">("tailscale");
  const [certTier, setCertTier] = useState<"own-domain" | "internal-acme" | "airgap">("own-domain");
  const [loginServer, setLoginServer] = useState("");
  const [httpsUrl, setHttpsUrl] = useState("");
  const [nodeName, setNodeName] = useState("");
  const [meshDetail, setMeshDetail] = useState<string | null>(null);
  const [pairingSvg, setPairingSvg] = useState<string | null>(null);
  const [pairingLinkUrl, setPairingLinkUrl] = useState<string | null>(null);
  const [pairingLinkOpen, setPairingLinkOpen] = useState(false);
  const [pairingExpiresAt, setPairingExpiresAt] = useState<string | null>(null);

  const [reloadTick, setReloadTick] = useState(0);

  const loadOnboarding = useCallback(() => {
    setLoading(true);
    setError(null);
    setReloadTick((n) => n + 1);
  }, []);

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
        setError(
          formatActionableError(
            "Could not load local inference setup.",
            err,
            "Check your connection and try again."
          )
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  useEffect(() => {
    if (!pairingSvg) return;
    const timer = window.setInterval(() => {
      void issueManagedLocalInferencePairing(window.location.origin)
        .then((next) => {
          setState((prev) => ({ ...(prev ?? next), ...next }));
          setPairingSvg(next.pairingSvg ?? null);
          setPairingExpiresAt(next.pairingExpiresAt ?? null);
        })
        .catch(() => {
          /* keep the last QR if rotation fails */
        });
    }, 90_000);
    return () => window.clearInterval(timer);
  }, [pairingSvg]);

  useEffect(() => {
    if (!state?.httpsUrl) return;
    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      ("standalone" in navigator &&
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone));
    if (!standalone) return;
    let cancelled = false;
    void (async () => {
      try {
        const report = await browserVerifyRegisteredEndpoint({
          httpsUrl: state.httpsUrl!,
          model: state.selectedModel,
        });
        if (cancelled) return;
        const reporter = reporterFromThisBrowser();
        const outcome = await verifyManagedLocalInference({ ...report, reporter });
        if (cancelled) return;
        setState((prev) => ({ ...(prev ?? outcome.stored), ...outcome.stored }));
        await reportManagedLocalInferenceDevice({
          role: reporter === "phone" ? "phone" : "workstation",
          nodeName: state.nodeName || new URL(state.httpsUrl!).hostname,
          nodeReachable: report.endpointReached ? true : report.tlsOrDnsFailed ? false : null,
          endpointAnswering: report.healthOk,
          modelLoaded: report.completionOk,
        });
      } catch {
        /* Devices tab shows the last stored check */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state?.httpsUrl, state?.nodeName, state?.selectedModel]);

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
      {state?.httpsUrl ? (
        <p className="mb-3 text-sm">
          <Link href="/devices" className="text-sky-700 hover:underline">
            Devices
          </Link>
          {" · "}
          Endpoint answering comes from a recent joined-device check, not from mesh presence alone.
        </p>
      ) : null}
      {loading ? (
        <PageLoadingState
          label="Loading local inference setup…"
          testId="local-inference-loading"
          className="mb-4"
        />
      ) : null}
      {error ? (
        <PageErrorState
          title="Local inference error"
          detail={formatActionableError(error)}
          nextStep="Check your computer's endpoint and network connection, then try again."
          onRetry={loadOnboarding}
          testId="local-inference-error"
        />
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
          <h2 className="text-sm font-medium">1. Detect computer</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            If this console is on the computer that will serve models, it measures computer memory
            and CPU. A hosted console cannot see visitor hardware, so this page reports navigator
            and optional WebGPU instead. GPU model is shown only when reported.
          </p>
          {state?.hostedExecutionBlocked && state.hardwareProbeCommand ? (
            <pre
              className="mt-3 overflow-x-auto rounded-md bg-slate-50 p-3 font-mono text-xs"
              data-testid="local-inference-hardware-command"
            >
              {state.hardwareProbeCommand}
            </pre>
          ) : null}
          {detect ? (
            <ul className="mt-3 space-y-1 text-sm">
              <li>
                Source:{" "}
                {detect.source === "console-host"
                  ? "measured on this computer"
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
            {state?.hostedExecutionBlocked
              ? "Ontologiql's hosted servers never join the mesh and never accept a Tailscale auth key. Run the join command on the machine that will serve models."
              : "Paste a one-time auth key. It is posted only to this console and is not stored."}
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
          {state?.hostedExecutionBlocked ? (
            <pre
              className="mt-3 overflow-x-auto rounded-md bg-slate-50 p-3 font-mono text-xs"
              data-testid="local-inference-mesh-command"
            >
              {state.meshJoinCommand ??
                (controlPlane === "headscale"
                  ? "tailscale up --auth-key=<one-time-key> --login-server=<headscale-url>"
                  : "tailscale up --auth-key=<one-time-key>")}
            </pre>
          ) : (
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
          )}
          {meshDetail ? <p className="mt-2 text-xs text-muted-foreground">{meshDetail}</p> : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || (!state?.hostedExecutionBlocked && !authKey.trim())}
            data-testid="local-inference-mesh-run"
            onClick={() => {
              void run("mesh", async () => {
                try {
                  const next = await meshManagedLocalInference({
                    authKey: state?.hostedExecutionBlocked ? undefined : authKey,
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
            {busy === "mesh"
              ? "Saving…"
              : state?.hostedExecutionBlocked
                ? "Save mesh settings"
                : "Use auth key"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-register"
        >
          <h2 className="text-sm font-medium">4. Register endpoint</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Paste the computer HTTPS address. Hermes and OpenClaw sit behind this one
            clawql-inference URL. They are not Agent Chat coding-agent providers.
          </p>
          <label className="mt-3 flex flex-col gap-1 text-xs text-muted-foreground">
            Computer HTTPS URL
            <input
              className="min-h-11 rounded-md border bg-background px-2 text-sm text-foreground"
              value={httpsUrl}
              onChange={(event) => setHttpsUrl(event.target.value)}
              placeholder="https://gpu-box.tailnet.ts.net"
              data-testid="local-inference-https-url"
            />
          </label>
          <label className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
            Computer name
            <input
              className="min-h-11 rounded-md border bg-background px-2 text-sm text-foreground"
              value={nodeName}
              onChange={(event) => setNodeName(event.target.value)}
              data-testid="local-inference-node-name"
            />
          </label>
          {state?.httpsUrl ? (
            <p className="mt-2 text-sm">
              Registered {state.httpsUrl}
              {state.registeredAt ? (
                <span title={formatAbsoluteCheckedAt(state.registeredAt)}>
                  {` · ${formatRelativeCheckedAt(state.registeredAt).replace(/^checked /, "")}`}
                </span>
              ) : null}
            </p>
          ) : null}
          {state?.removedAt && !state.httpsUrl ? (
            <p className="mt-2 text-sm" data-testid="local-inference-removed">
              The local inference endpoint was removed.
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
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
            {admin && state?.httpsUrl ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                data-testid="local-inference-remove-run"
                onClick={() => {
                  void run("remove", async () => {
                    const next = await removeManagedLocalInference();
                    setState((prev) => ({ ...(prev ?? next), ...next }));
                    setHttpsUrl("");
                    setPairingSvg(null);
                    setPairingLinkUrl(null);
                    setPairingLinkOpen(false);
                    setPairingExpiresAt(null);
                  });
                }}
              >
                {busy === "remove" ? "Removing…" : "Remove endpoint"}
              </Button>
            ) : null}
          </div>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-verify"
        >
          <h2 className="text-sm font-medium">5. Verify</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            This browser fetches the registered endpoint for health and a tiny completion, then
            reports the result. The cloud does not probe the computer. A desktop result is
            provisional. The phone check is the meaningful green state. The report is a device
            attestation, not a cloud measurement.
          </p>
          {state?.lastVerify ? (
            <p className="mt-3 text-sm" data-testid="local-inference-last-verify">
              <span title={formatAbsoluteCheckedAt(state.lastVerify.at)}>
                Last verify: {state.lastVerify.status},{" "}
                {formatRelativeCheckedAt(state.lastVerify.at)}.
              </span>{" "}
              {state.lastVerify.detail}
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
                  throw new Error(
                    "Register endpoint: paste the computer's HTTPS URL before Verify."
                  );
                }
                const report = await browserVerifyRegisteredEndpoint({
                  httpsUrl: state.httpsUrl,
                  model: state.selectedModel,
                });
                const reporter = reporterFromThisBrowser();
                const outcome = await verifyManagedLocalInference({ ...report, reporter });
                await reportManagedLocalInferenceDevice({
                  role: reporter === "phone" ? "phone" : "workstation",
                  nodeName: state.nodeName || new URL(state.httpsUrl).hostname,
                  nodeReachable: report.endpointReached
                    ? true
                    : report.tlsOrDnsFailed
                      ? false
                      : null,
                  endpointAnswering: report.healthOk,
                  modelLoaded: report.completionOk,
                });
                setState((prev) => ({ ...(prev ?? outcome.stored), ...outcome.stored }));
                if (!outcome.advanced) {
                  setDiagnosis(
                    outcome.diagnosis
                      ? `${outcome.diagnosis.detail} Remedy: ${outcome.diagnosis.remedy}`
                      : (outcome.stored.lastVerify?.detail ??
                          "Verify: the browser report did not include a successful completion.")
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
          data-testid="local-inference-pair"
        >
          <h2 className="text-sm font-medium">6. Pair the phone</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            After the desktop endpoint check passes, this page shows a QR. One pairing intent covers
            the QR and the optional link. Redeeming either path pairs one phone. The QR expires in
            two minutes and rotates while displayed.
          </p>
          {pairingSvg ? (
            <div
              className="mt-3 inline-block rounded-md bg-white p-2"
              data-testid="local-inference-pair-qr"
              dangerouslySetInnerHTML={{ __html: pairingSvg }}
            />
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              Finish the desktop verify before showing a QR.
            </p>
          )}
          {pairingSvg ? (
            <div className="mt-3">
              <button
                type="button"
                className="inline-flex min-h-11 items-center text-xs text-sky-700 hover:underline"
                data-testid="local-inference-pair-show-link"
                onClick={() => {
                  if (pairingLinkOpen) {
                    setPairingLinkOpen(false);
                    return;
                  }
                  void run("pair-link", async () => {
                    const next = await issueManagedLocalInferencePairing(
                      window.location.origin,
                      "link"
                    );
                    setState((prev) => ({ ...(prev ?? next), ...next }));
                    setPairingLinkUrl(next.pairingLinkUrl ?? null);
                    setPairingLinkOpen(true);
                  });
                }}
              >
                {pairingLinkOpen ? "Hide link" : "Can't scan? Show link"}
              </button>
              {pairingLinkOpen && pairingLinkUrl ? (
                <p
                  className="mt-2 break-all text-xs text-muted-foreground"
                  data-testid="local-inference-pair-url"
                >
                  {pairingLinkUrl}
                </p>
              ) : null}
            </div>
          ) : null}
          {pairingExpiresAt ? (
            <p className="mt-2 text-xs text-muted-foreground">
              QR expires in two minutes and rotates while this page stays open.
            </p>
          ) : null}
          {state?.phoneVerify ? (
            <p className="mt-2 text-sm" data-testid="local-inference-phone-verify">
              Phone verify: {state.phoneVerify.status}. {state.phoneVerify.detail}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-3"
            disabled={busy !== null || state?.lastVerify?.status !== "ok"}
            data-testid="local-inference-pair-run"
            onClick={() => {
              void run("pair", async () => {
                const next = await issueManagedLocalInferencePairing(window.location.origin);
                setState((prev) => ({ ...(prev ?? next), ...next }));
                setPairingSvg(next.pairingSvg ?? null);
                setPairingLinkUrl(null);
                setPairingLinkOpen(false);
                setPairingExpiresAt(next.pairingExpiresAt ?? null);
              });
            }}
          >
            {busy === "pair" ? "Issuing…" : pairingSvg ? "Rotate pairing QR" : "Show pairing QR"}
          </Button>
        </section>

        <section
          className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          data-testid="local-inference-pwa"
        >
          <h2 className="text-sm font-medium">7. PWA</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Install this console on a phone. The org endpoint is already registered, so the phone
            does not need a second local-inference setup. iOS uses Share, then Add to Home Screen.
            Android can use the browser install prompt. Agent Chat stays network-only in the service
            worker.
          </p>
          <p className="mt-3 text-sm">
            Use the browser install control for Ontologiql Cloud, or open{" "}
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
            disabled={busy !== null || state?.phoneVerify?.status !== "ok"}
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

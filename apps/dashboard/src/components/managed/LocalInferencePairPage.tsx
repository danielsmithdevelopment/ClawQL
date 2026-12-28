"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import { PageErrorState, PageLoadingState } from "@/components/managed/PageState";
import { Button } from "@/components/ui/button";
import {
  consumeManagedLocalInferencePairing,
  reportManagedLocalInferenceDevice,
  verifyManagedLocalInference,
  type ManagedLocalInferenceState,
} from "@/lib/managed/client";
import { browserVerifyRegisteredEndpoint } from "@/lib/managed/live/local-inference-browser-check";

export function LocalInferencePairPage() {
  const params = useSearchParams();
  const token = params.get("t") ?? "";
  const [state, setState] = useState<ManagedLocalInferenceState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void consumeManagedLocalInferencePairing(token)
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Pair phone: could not consume the token.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const httpsUrl = state?.pairedHttpsUrl || state?.httpsUrl || null;
  const controlPlane = state?.pairedControlPlane || state?.meshControlPlane;
  const headscaleUrl = state?.pairedMeshLoginServer || state?.meshLoginServer || null;
  const pairingFailed = Boolean(error) || !token;
  const recovery = "Go back to the computer. The pairing page there will show a new code.";

  return (
    <PageChrome
      crumbs={["Local inference", "Pair phone"]}
      title="Pair this phone"
      description={
        httpsUrl
          ? "This phone already knows the organization and endpoint. Join the tailnet, verify the computer from this device, then add Ontologiql Cloud to the home screen."
          : pairingFailed
            ? recovery
            : "Opening the pairing code from the computer."
      }
    >
      {!token ? (
        <PageErrorState
          title="Missing pairing code"
          detail="This page needs a pairing code from the computer."
          nextStep={recovery}
          testId="local-inference-pair-error"
        />
      ) : null}
      {error ? (
        <PageErrorState
          title="Pairing failed"
          detail={error}
          nextStep={recovery}
          testId="local-inference-pair-error"
        />
      ) : null}
      {diagnosis ? (
        <p className="mb-3 text-sm text-amber-800" data-testid="local-inference-pair-diagnosis">
          {diagnosis}
        </p>
      ) : null}

      {httpsUrl ? (
        <div className="grid gap-4">
          <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
            <h2 className="text-sm font-medium">Endpoint</h2>
            <p className="mt-2 break-all text-sm" data-testid="local-inference-pair-endpoint">
              {state?.pairedNodeName || state?.nodeName || "computer"} · {httpsUrl}
            </p>
          </section>

          <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
            <h2 className="text-sm font-medium">Join the tailnet</h2>
            {controlPlane === "headscale" ? (
              <>
                <p className="mt-2 text-sm text-muted-foreground">
                  Open Tailscale and join this Headscale control plane. If Tailscale does not pick
                  up the server, paste this URL into Tailscale settings.
                </p>
                {headscaleUrl ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <code
                      className="rounded-md bg-slate-50 px-2 py-1 font-mono text-xs"
                      data-testid="local-inference-pair-headscale-url"
                    >
                      {headscaleUrl}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="local-inference-pair-copy-headscale"
                      onClick={() => {
                        void navigator.clipboard.writeText(headscaleUrl).then(() => {
                          setCopied(true);
                        });
                      }}
                    >
                      {copied ? "Copied" : "Copy URL"}
                    </Button>
                  </div>
                ) : (
                  <p className="mt-2 text-sm">
                    Paste the Headscale login server from the workstation setup into Tailscale
                    settings.
                  </p>
                )}
              </>
            ) : (
              <p className="mt-2 text-sm text-muted-foreground">
                Open Tailscale, sign in, and join the same hosted tailnet as the workstation.
              </p>
            )}
          </section>

          <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
            <h2 className="text-sm font-medium">Verify from this phone</h2>
            <p className="mt-2 text-xs text-muted-foreground">
              The phone result is the real one. This report is an attestation from the joined
              device. The hosted console does not poll the computer.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-3"
              disabled={busy !== null}
              data-testid="local-inference-pair-verify"
              onClick={() => {
                void (async () => {
                  setBusy("verify");
                  setError(null);
                  setDiagnosis(null);
                  try {
                    const report = await browserVerifyRegisteredEndpoint({
                      httpsUrl,
                      model: state?.selectedModel ?? null,
                    });
                    const outcome = await verifyManagedLocalInference({
                      ...report,
                      reporter: "phone",
                    });
                    setState((prev) => ({ ...(prev ?? outcome.stored), ...outcome.stored }));
                    await reportManagedLocalInferenceDevice({
                      role: "phone",
                      nodeName:
                        state?.pairedNodeName || state?.nodeName || new URL(httpsUrl).hostname,
                      nodeReachable: report.endpointReached
                        ? true
                        : report.tlsOrDnsFailed
                          ? false
                          : null,
                      endpointAnswering: report.healthOk,
                      modelLoaded: report.completionOk,
                    });
                    if (!outcome.advanced) {
                      setDiagnosis(
                        outcome.diagnosis
                          ? `${outcome.diagnosis.detail} Remedy: ${outcome.diagnosis.remedy}`
                          : "Verify: the phone report did not include a successful completion."
                      );
                    }
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Phone verify failed.");
                  } finally {
                    setBusy(null);
                  }
                })();
              }}
            >
              {busy === "verify" ? "Verifying…" : "Verify from this phone"}
            </Button>
            {state?.phoneVerify ? (
              <p className="mt-2 text-sm">
                Phone verify: {state.phoneVerify.status}. {state.phoneVerify.detail}
              </p>
            ) : null}
          </section>

          <section className="rounded-xl bg-card p-4 ring-1 ring-foreground/10">
            <h2 className="text-sm font-medium">Add to Home Screen</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              iOS cannot add a PWA from code. Use Share, then Add to Home Screen. Android can show
              an install prompt when the browser offers one.
            </p>
            {installEvent ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-3"
                data-testid="local-inference-pair-install"
                onClick={() => {
                  void installEvent.prompt();
                }}
              >
                Install Ontologiql Cloud
              </Button>
            ) : (
              <p className="mt-2 text-sm">
                On iPhone, open Share and choose Add to Home Screen. Then open{" "}
                <Link href="/" className="text-sky-700 hover:underline">
                  Home
                </Link>
                .
              </p>
            )}
          </section>
        </div>
      ) : token && !error ? (
        <PageLoadingState label="Reading the pairing code…" testId="local-inference-pair-loading" />
      ) : null}
    </PageChrome>
  );
}

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
};

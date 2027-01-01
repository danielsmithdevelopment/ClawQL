"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import { Button } from "@/components/ui/button";
import {
  fetchManagedLocalInference,
  reportManagedLocalInferenceDevice,
  verifyManagedLocalInference,
  type ManagedLocalInferenceState,
} from "@/lib/managed/client";
import {
  browserVerifyRegisteredEndpoint,
  reporterFromThisBrowser,
} from "@/lib/managed/live/local-inference-browser-check";
import { formatAbsoluteCheckedAt, formatRelativeAge } from "@/lib/managed/relative-time";

function triLabel(value: boolean | null | undefined): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "not reported";
}

export function LocalInferenceDevicesPage() {
  const [state, setState] = useState<ManagedLocalInferenceState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const refreshFromThisDevice = useCallback(async (current: ManagedLocalInferenceState) => {
    if (!current.httpsUrl) return current;
    const report = await browserVerifyRegisteredEndpoint({
      httpsUrl: current.httpsUrl,
      model: current.selectedModel,
    });
    const reporter = reporterFromThisBrowser();
    const outcome = await verifyManagedLocalInference({ ...report, reporter });
    return reportManagedLocalInferenceDevice({
      role: reporter === "phone" ? "phone" : "workstation",
      nodeName: current.nodeName || new URL(current.httpsUrl).hostname,
      nodeReachable: report.endpointReached ? true : report.tlsOrDnsFailed ? false : null,
      endpointAnswering: report.healthOk,
      modelLoaded: report.completionOk,
    }).then((devicesState) => ({ ...outcome.stored, ...devicesState }));
  }, []);

  const [reloadTick, setReloadTick] = useState(0);

  const loadDevices = useCallback(() => {
    setLoading(true);
    setError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedLocalInference()
      .then(async (next) => {
        if (cancelled) return;
        setState(next);
        setLoading(false);
        if (!next.httpsUrl) return;
        setBusy(true);
        try {
          const refreshed = await refreshFromThisDevice(next);
          if (!cancelled) setState(refreshed);
        } catch (err) {
          if (!cancelled) {
            setError(
              formatActionableError(
                "Could not verify the local inference computer from this device.",
                err,
                "Confirm your device is on the tailnet and try again."
              )
            );
          }
        } finally {
          if (!cancelled) setBusy(false);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setError(
          formatActionableError(
            "Could not load devices.",
            err,
            "Check your connection and try again."
          )
        );
      });
    return () => {
      cancelled = true;
    };
  }, [refreshFromThisDevice, reloadTick]);

  const devices = state?.devices ?? [];

  return (
    <PageChrome
      crumbs={["Devices"]}
      title="Devices"
      description="A joined browser or phone reports computer presence, endpoint answering, and model loaded as three separate states. This hosted console does not query Headscale. A client report is an attestation, not a measurement."
      actions={
        <Link
          href="/local-inference"
          className="inline-flex min-h-11 items-center text-sm text-sky-700 hover:underline"
        >
          Local inference
        </Link>
      }
    >
      {error ? (
        <PageErrorState
          title="Could not check devices"
          detail={error}
          nextStep="Confirm this device is connected to your network and try again."
          onRetry={loadDevices}
          testId="devices-error"
        />
      ) : null}
      <p className="mb-3 text-xs text-muted-foreground">
        Launch scope is one workstation and one phone. This list does not keep operating system or
        last-seen fields for a workforce view.
      </p>
      {loading ? (
        <PageLoadingState label="Loading devices…" testId="devices-loading" />
      ) : error && devices.length === 0 ? null : devices.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="devices-empty">
          No device has reported yet. Open this page from a browser or phone on the mesh after the
          endpoint is registered.
        </p>
      ) : (
        <ul className="grid gap-3" data-testid="devices-list">
          {devices.map((device) => (
            <li
              key={device.role}
              className="rounded-xl bg-card p-4 ring-1 ring-foreground/10"
              data-testid={`devices-${device.role}`}
            >
              <p className="text-sm font-medium">
                {device.role === "phone" ? "Phone" : "Workstation"} · {device.nodeName}
              </p>
              <ul className="mt-2 space-y-1 text-sm">
                <li>Computer reachable: {triLabel(device.nodeReachable)}</li>
                <li>Endpoint answering: {triLabel(device.endpointAnswering)}</li>
                <li>Model loaded: {triLabel(device.modelLoaded)}</li>
                <li title={formatAbsoluteCheckedAt(device.checkedAt)}>
                  Last checked from this {device.role === "phone" ? "phone" : "workstation"}:{" "}
                  {formatRelativeAge(device.checkedAt, nowMs)}
                </li>
              </ul>
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="mt-4"
        disabled={busy || !state?.httpsUrl}
        data-testid="devices-recheck"
        onClick={() => {
          if (!state) return;
          setBusy(true);
          setError(null);
          void refreshFromThisDevice(state)
            .then(setState)
            .catch((err: unknown) => {
              setError(err instanceof Error ? err.message : "Devices check failed.");
            })
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Checking…" : "Re-check from this device"}
      </Button>
    </PageChrome>
  );
}

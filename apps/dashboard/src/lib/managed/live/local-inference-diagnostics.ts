/**
 * Named verify diagnostics. Each failure names the step and the remedy.
 */
import type { LocalInferenceCertTier } from "@/lib/managed/local-inference-url";

export type LocalInferenceDiagnoseInput = {
  readonly registeredUrl: string;
  readonly certTier: LocalInferenceCertTier | null;
  readonly healthOk: boolean;
  readonly healthStatus: number | null;
  readonly completionOk: boolean;
  readonly completionChars: number;
  readonly completionTimedOut: boolean;
  readonly browserError: string | null;
  readonly mixedContent: boolean;
  readonly corsBlocked: boolean;
  readonly endpointIsHttp: boolean;
  readonly pageIsHttps: boolean;
  readonly memoryBytes: number | null;
  readonly memoryFloorGb: number | null;
  readonly previouslyWorked: boolean;
  readonly platform: string | null;
  readonly tlsOrDnsFailed?: boolean;
};

export type LocalInferenceDiagnosis = {
  readonly step: string;
  readonly remedy: string;
  readonly detail: string;
};

function memoryGb(bytes: number | null): number | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  return Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10;
}

function sleepRemedy(platform: string | null): string {
  const p = (platform ?? "").toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) {
    return "On macOS, open System Settings → Energy and turn off sleep while the node is serving, or run caffeinate.";
  }
  if (p.includes("win")) {
    return "On Windows, open Settings → System → Power and set Sleep to Never while the node is serving.";
  }
  return "On Linux, disable suspend in the desktop power settings or run systemd-inhibit while clawql-inference is serving.";
}

function certTierLabel(tier: LocalInferenceCertTier | null): string {
  if (tier === "own-domain") return "own-domain";
  if (tier === "internal-acme") return "internal-acme";
  if (tier === "airgap") return "airgap";
  return "the certificate tier chosen at Mesh and certificate";
}

export function diagnoseLocalInferenceVerify(
  input: LocalInferenceDiagnoseInput,
): LocalInferenceDiagnosis {
  if (input.previouslyWorked && !input.completionOk) {
    return {
      step: "Verify",
      remedy: sleepRemedy(input.platform),
      detail: `Verify: the endpoint worked, then stopped. The machine likely slept. ${sleepRemedy(input.platform)}`,
    };
  }

  if (input.mixedContent || (input.pageIsHttps && input.endpointIsHttp)) {
    return {
      step: "Verify",
      remedy:
        "Register an https:// MagicDNS or operator-domain name. A browser on an https console cannot call an http:// node (mixed content).",
      detail:
        "Verify: the browser blocked the request as mixed content because the registered endpoint is HTTP while this console is HTTPS.",
    };
  }

  if (input.endpointIsHttp && !input.pageIsHttps) {
    return {
      step: "Register endpoint",
      remedy: `Issue a certificate for the node name (${certTierLabel(input.certTier)}) and register the https:// URL. HTTP is refused for non-loopback hosts.`,
      detail: `Register endpoint: the node is serving HTTP, not HTTPS. Certificate tier: ${certTierLabel(input.certTier)}. Check DNS-01 or the air-gap certificate issuance for that tier.`,
    };
  }

  if (input.corsBlocked) {
    return {
      step: "Verify",
      remedy:
        "Pin clawql-inference CORS to this console origin (CLAWQL_INFERENCE_CORS_ORIGIN). A wildcard origin is refused.",
      detail:
        "Verify: the browser blocked the request because the inference CORS origin is not pinned to this console.",
    };
  }

  const error = (input.browserError ?? "").toLowerCase();
  const neverAppeared =
    error.includes("enotfound") ||
    error.includes("nxdomain") ||
    error.includes("name not resolved") ||
    error.includes("dns") ||
    error.includes("err_name_not_resolved");
  if (input.tlsOrDnsFailed) {
    return {
      step: "Mesh and certificate",
      remedy:
        "Confirm the node is on the chosen control plane and that a certificate was issued for the registered HTTPS name. A no-cors probe did not reach the endpoint, so this is DNS, TLS, or the service bind — not CORS.",
      detail:
        "Mesh and certificate: this browser could not complete DNS or TLS to the registered HTTPS name. CORS is not the remaining cause.",
    };
  }

  if (neverAppeared) {
    return {
      step: "Mesh and certificate",
      remedy:
        "Confirm the one-time auth key is unexpired, the node joined the chosen control plane (Headscale or hosted Tailscale), and the mesh client is running.",
      detail:
        "Mesh and certificate: the node never appeared on the mesh. The auth key may be expired, the control plane may be wrong, or the mesh client may not be running.",
    };
  }

  const refused =
    error.includes("econnrefused") || error.includes("connection refused");
  if (!input.healthOk && refused && !input.corsBlocked) {
    return {
      step: "Verify",
      remedy:
        "Start clawql-inference on the node and publish it on the registered HTTPS name. A loopback-only bind is not reachable from the mesh hostname.",
      detail:
        "Verify: the node is named, but the endpoint refused the connection. clawql-inference is not running, or it is bound to loopback only without an HTTPS front on the mesh name.",
    };
  }

  if (!input.healthOk && (error.includes("failed to fetch") || error.includes("networkerror"))) {
    return {
      step: "Verify",
      remedy:
        "Confirm the node appears on the chosen control plane, then start clawql-inference and publish it on the registered HTTPS name. A browser Failed to fetch result does not distinguish a missing mesh name from a loopback-only bind.",
      detail:
        "Verify: this browser could not fetch the registered HTTPS name. The node may never have appeared on the mesh, or clawql-inference may be down or bound to loopback only.",
    };
  }

  if (input.completionTimedOut) {
    const have = memoryGb(input.memoryBytes);
    const floor = input.memoryFloorGb;
    const memoryCopy =
      have != null && floor != null
        ? `This machine reports ${have} GB; the selected checkpoint needs ${floor} GB.`
        : floor != null
          ? `The selected checkpoint needs ${floor} GB of memory.`
          : "Compare reported memory with the checkpoint floor.";
    return {
      step: "Verify",
      remedy: `Wait for the model download to finish, pick a smaller checkpoint, or free memory. ${memoryCopy}`,
      detail: `Verify: the tiny completion timed out. The model may still be downloading, memory may be below the floor, or the checkpoint may be wrong. ${memoryCopy}`,
    };
  }

  if (input.healthOk && !input.completionOk) {
    return {
      step: "Verify",
      remedy:
        "Confirm clawql-inference finished loading the selected checkpoint and that /v1/chat/completions returns text. Health alone is not enough.",
      detail:
        "Verify: health answered, but the tiny completion did not return text. Advance only after a real completion.",
    };
  }

  if (!input.healthOk && input.healthStatus != null && input.healthStatus >= 400) {
    return {
      step: "Verify",
      remedy:
        "Confirm /healthz on the registered HTTPS name. A TLS or virtual-key failure here is not a successful join.",
      detail: `Verify: health on the registered endpoint returned HTTP ${input.healthStatus}.`,
    };
  }

  return {
    step: "Verify",
    remedy:
      "Re-run the browser health check and tiny completion against the registered HTTPS name, then submit the report.",
    detail: `Verify: the browser report for ${input.registeredUrl} did not include a successful completion.`,
  };
}

export function successfulCompletionReport(input: {
  readonly healthOk: boolean;
  readonly completionOk: boolean;
  readonly completionChars: number;
}): boolean {
  return (
    input.healthOk === true &&
    input.completionOk === true &&
    Number.isFinite(input.completionChars) &&
    input.completionChars > 0
  );
}

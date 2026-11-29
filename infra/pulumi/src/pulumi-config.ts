import * as pulumi from "@pulumi/pulumi";
import {
  DEFAULT_INSTANCE_TYPES,
  PROFILE_DEFAULT_INSTANCE,
  parseCloudTarget,
  parseManagedTier,
  parseSyncProvider,
  type ProvisionInputs,
} from "./types.js";
import { defaultProfileForCloud, parseProvisionProfile } from "./profiles.js";
import { syncPrefixForTier, ssmParameterPrefixForTenant } from "./tiers.js";
import {
  assertNoDashboardHarnessFlags,
  DASHBOARD_HARNESS_FORBIDDEN_FLAGS,
} from "./dashboard-harness.js";

function parseCsv(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Load stack config from Pulumi config namespace `clawql`. */
export function loadProvisionInputs(): ProvisionInputs {
  const cfg = new pulumi.Config("clawql");
  // V1 / audit 8.01 — refuse dashboard harness / mock flags at provision time.
  const harnessEnv: Record<string, string | undefined> = {};
  for (const flag of DASHBOARD_HARNESS_FORBIDDEN_FLAGS) {
    harnessEnv[flag] = cfg.get(flag) ?? undefined;
  }
  // Also accept a nested map clawql:dashboardExtraEnv (JSON object of name→value).
  const extraRaw = cfg.get("dashboardExtraEnv");
  if (extraRaw?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(extraRaw);
    } catch {
      throw new Error("clawql:dashboardExtraEnv must be a JSON object of env name→value");
    }
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("clawql:dashboardExtraEnv must be a JSON object of env name→value");
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      harnessEnv[k] = v == null ? undefined : String(v);
    }
  }
  assertNoDashboardHarnessFlags(harnessEnv, "pulumi clawql config");

  const tier = parseManagedTier(cfg.get("tier"));
  const tenantId = cfg.get("tenantId") ?? undefined;
  const cloud = parseCloudTarget(cfg.require("cloud"));

  const profileRaw = cfg.get("profile");
  const profile = profileRaw ? parseProvisionProfile(profileRaw) : defaultProfileForCloud(cloud);

  const syncBucket =
    cfg.get("syncBucket") ??
    (profile === "edge" || profile === "team-vault" || profile === "idp-k3s" || profile === "eks"
      ? "clawql-vault-prod"
      : undefined);
  if (!syncBucket) {
    throw new Error("clawql:syncBucket is required (except when using edge defaults)");
  }

  const syncProvider = parseSyncProvider(cfg.get("syncProvider"));
  const needsSyncPrefix = profile === "golden-host" || profile === "team-vault";
  const syncPrefix = needsSyncPrefix
    ? syncPrefixForTier(tier, {
        tenantId,
        customPrefix: cfg.get("syncPrefix") ?? undefined,
      })
    : (cfg.get("syncPrefix") ?? (tenantId ? `tenant/${tenantId}/` : "shared/"));

  const needsGoldenImage = profile === "golden-host" && (cloud === "aws" || cloud === "gcp");
  const goldenImageId = needsGoldenImage
    ? cfg.require("goldenImageId")
    : (cfg.get("goldenImageId") ?? undefined);

  const region =
    cfg.get("region") ??
    (cloud === "aws" || profile === "idp-k3s" || profile === "eks" ? "us-east-1" : "us-central1");
  const instanceType =
    cfg.get("instanceType") ?? PROFILE_DEFAULT_INSTANCE[profile] ?? DEFAULT_INSTANCE_TYPES[cloud];

  const useSsmSecrets = cfg.getBoolean("useSsmSecrets") ?? tier === "dedicated";
  const ssmParameterPrefix =
    cfg.get("ssmParameterPrefix") ??
    (tenantId && useSsmSecrets ? ssmParameterPrefixForTenant(tenantId) : undefined);

  const startManagedGateway =
    cfg.getBoolean("startManagedGateway") ?? (tier === "dedicated" || tier === "enterprise");

  const cloudflareAccountId = new pulumi.Config("cloudflare").get("accountId");
  const gcpProject = new pulumi.Config("gcp").get("project");

  return {
    cloud,
    profile,
    tier,
    tenantId,
    syncBucket,
    syncProvider,
    syncPrefix,
    goldenImageId,
    instanceType,
    region,
    useSsmSecrets,
    ssmParameterPrefix,
    startManagedGateway,
    cloudflareAccountId,
    gcpProject,
    gcpZone: cfg.get("gcpZone") ?? `${region}-a`,

    edgeNamePrefix: cfg.get("edgeNamePrefix") ?? "clawql",
    r2Location: cfg.get("r2Location") ?? undefined,
    d1LocationHint: cfg.get("d1LocationHint") ?? undefined,
    deployWorkerStub: cfg.getBoolean("deployWorkerStub") ?? false,
    workerScriptName: cfg.get("workerScriptName") ?? undefined,
    idpProxyOrigin: cfg.get("idpProxyOrigin") ?? undefined,

    ebsVolumeSizeGb: cfg.getNumber("ebsVolumeSizeGb") ?? 200,
    sshCidrBlocks: parseCsv(cfg.get("sshCidrBlocks")),
    apiCidrBlocks: parseCsv(cfg.get("apiCidrBlocks")),
    mcpHttpCidrBlocks: parseCsv(cfg.get("mcpHttpCidrBlocks")),
    allowPublicMcp: cfg.getBoolean("allowPublicMcp") ?? false,
    gitopsRepoUrl: cfg.get("gitopsRepoUrl") ?? undefined,

    eksClusterName: cfg.get("eksClusterName") ?? undefined,
    eksVersion: cfg.get("eksVersion") ?? "1.32",
    eksPublicEndpoint: cfg.getBoolean("eksPublicEndpoint") ?? true,
    eksReservedDesiredSize: cfg.getNumber("eksReservedDesiredSize") ?? 2,
    eksReservedMinSize: cfg.getNumber("eksReservedMinSize") ?? 1,
    eksReservedMaxSize: cfg.getNumber("eksReservedMaxSize") ?? 4,
    vpcId: cfg.get("vpcId") ?? undefined,
    subnetIds: parseCsv(cfg.get("subnetIds")),
  };
}

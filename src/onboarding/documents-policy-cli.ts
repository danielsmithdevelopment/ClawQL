/**
 * Self-hosted document policy. No API key is required: the operator writes
 * the local policy file. Hosted multi-tenant installs use the console instead.
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  loadDocumentDataPolicyEffect,
  writeJsonObjectFileAtomic,
  type DocumentDataPolicy,
} from "clawql-core";
import { Effect } from "effect";

function truthy(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function hosted(env: NodeJS.ProcessEnv): boolean {
  return truthy(env.CLAWQL_MANAGED_MULTI_TENANT);
}

function documentsPolicyHome(env: NodeJS.ProcessEnv): string {
  const home = env.CLAWQL_HOME?.trim();
  if (home) return resolve(home);
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return resolve(userHome, ".ClawQL");
}

function policyPath(env: NodeJS.ProcessEnv): string {
  return join(documentsPolicyHome(env), "Dashboard", "data-policy.json");
}

export async function runDocumentsPolicyCli(input: {
  readonly action: string | undefined;
  readonly providers: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const source = input.env ?? process.env;
  const env = { ...source };
  if (!env.CLAWQL_HOME?.trim()) {
    env.CLAWQL_HOME = documentsPolicyHome(env);
  }
  if (hosted(env)) {
    console.error(
      "Hosted companies set this in the console. This command is for a self-hosted install."
    );
    return 1;
  }
  const action = input.action ?? "show";
  if (action === "show") {
    const policy = await Effect.runPromise(loadDocumentDataPolicyEffect({ env }));
    console.log(`documents: ${policy.documents}`);
    console.log(
      policy.allowedProviders.length
        ? `providers: ${policy.allowedProviders.join(", ")}`
        : "providers: none"
    );
    console.log(
      "Ontologiql stores your documents and does not send them to any AI provider until you allow providers."
    );
    return 0;
  }
  if (action !== "allow-cloud" && action !== "keep-local") {
    console.error("Usage: clawql documents policy|allow-cloud|keep-local [--provider NAME]");
    return 1;
  }
  const providers =
    action === "allow-cloud"
      ? (input.providers ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  if (action === "allow-cloud" && providers.length === 0) {
    console.error("Name at least one provider: clawql documents allow-cloud --provider anthropic");
    return 1;
  }
  const next: DocumentDataPolicy = {
    version: 1,
    documents: action === "allow-cloud" ? "cloud_allowed" : "local_only",
    allowedProviders: providers,
    changedBy: "local-operator",
    changedAt: new Date().toISOString(),
  };
  const path = policyPath(env);
  await mkdir(dirname(path), { recursive: true });
  await writeJsonObjectFileAtomic(path, next, { mode: 0o600, env });
  if (next.documents === "cloud_allowed") {
    console.log(
      `Ontologiql sends relevant parts of your documents to ${providers.join(", ")} when someone asks a question.`
    );
  } else {
    console.log("Ontologiql stores your documents and does not send them to any AI provider.");
  }
  return 0;
}

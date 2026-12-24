/**
 * Pi launch setup for Cloud Agent Chat.
 * Asks Pi for its own model list. Does not read credential files.
 * When Pi has no model and a loopback local model is up, points Pi at that server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { Effect } from "effect";

import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";

import { localModelBaseUrl, type AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

const LIST_MS = 5_000;

async function findPi(pathEnv: string): Promise<string | null> {
  for (const dir of pathEnv.split(delimiter).filter((part) => part.length > 0)) {
    const candidate = join(dir, "pi");
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

export function piListsOwnModels(output: string): boolean {
  const text = output.trim();
  if (!text) return false;
  if (/No models available/i.test(text)) return false;
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed || /^provider\s+model\b/i.test(trimmed)) return false;
    return /^\S+\s+\S+/.test(trimmed);
  });
}

function listPiModels(piPath: string, env: NodeJS.ProcessEnv): Promise<string> {
  assertHostExecutionAllowed("listPiModels", env);
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(piPath, ["--list-models"], {
      env: {
        ...env,
        PATH: env.PATH,
        HOME: env.HOME,
        ...(env.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve(output);
    }, LIST_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(output);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(output);
    });
  });
}

function openAiBaseUrl(base: string): string {
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

export async function preparePiLocalAgentDir(input: {
  readonly orgId: string;
  readonly models: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  const dir = await Effect.runPromise(
    resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "pi-agent"],
      env: input.env,
    }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)))
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          ollama: {
            baseUrl: openAiBaseUrl(localModelBaseUrl(input.env)),
            api: "openai-completions",
            apiKey: "ollama",
            models: input.models.map((id) => ({ id })),
          },
        },
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  return dir;
}

export async function piChatModels(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly local: AgentChatProvider;
}): Promise<readonly string[]> {
  const piPath = await findPi(input.env.PATH ?? "");
  if (!piPath) return ["Agent default"];
  const listed = await listPiModels(piPath, input.env);
  if (piListsOwnModels(listed)) return ["Agent default"];
  if (input.local.available && input.local.models.length > 0) return input.local.models;
  return ["Agent default"];
}

export async function piLaunchEnv(input: {
  readonly orgId: string;
  readonly modelId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly local: AgentChatProvider;
}): Promise<NodeJS.ProcessEnv> {
  const localModel = input.local.available && input.local.models.includes(input.modelId);
  if (!localModel) return { NODE_ENV: input.env.NODE_ENV };
  const models = await piChatModels({ env: input.env, local: input.local });
  if (!models.includes(input.modelId)) return { NODE_ENV: input.env.NODE_ENV };
  const dir = await preparePiLocalAgentDir({
    orgId: input.orgId,
    models: input.local.models,
    env: input.env,
  });
  return { NODE_ENV: input.env.NODE_ENV, PI_CODING_AGENT_DIR: dir };
}

/**
 * Inventory-only probe: lists official coding agents with agents/launch disabled.
 * Does not start ACP children. Loaded under fs-audit-preload (and optionally strace).
 */
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const inventoryPath = join(
  root,
  "apps/dashboard/src/lib/managed/live/agent-chat-inventory.ts"
);

const mod = await import(pathToFileURL(inventoryPath).href);
const listOfficialCodingAgentsEffect = mod.listOfficialCodingAgentsEffect;

if (typeof listOfficialCodingAgentsEffect !== "function") {
  throw new Error("listOfficialCodingAgentsEffect missing from agent-chat-inventory");
}

const env = {
  ...process.env,
  // Inventory / path probe only — no runner, no turn launch.
  CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
  CLAWQL_AGENT_CHAT_AGENTS_DISABLED: "1",
};

const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
const summary = {
  ok: true,
  mode: "inventory-only",
  agentCount: agents.length,
  present: agents.filter((a) => a.present).map((a) => a.id),
  launchable: agents.filter((a) => a.launch).map((a) => a.id),
};

process.stdout.write(`${JSON.stringify(summary)}\n`);

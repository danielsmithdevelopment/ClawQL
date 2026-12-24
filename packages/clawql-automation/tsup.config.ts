import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "notify/notify": "src/notify/notify.ts",
    "schedule/schedule": "src/schedule/schedule.ts",
    "workflow/workflow": "src/workflow/workflow.ts",
    "workflow/suspend-resume": "src/workflow/suspend-resume.ts",
    "argocd/argocd": "src/argocd/argocd.ts",
    "nats/env": "src/nats/env.ts",
    "nats/client": "src/nats/client.ts",
    "nats/publish-hooks": "src/nats/publish-hooks.ts",
    "nats/cli": "src/nats/cli.ts",
    "nats/bootstrap-cli": "src/nats/bootstrap-cli.ts",
    "nats/agent-bridge": "src/nats/agent-bridge.ts",
    "nats/agent-bridge-cli": "src/nats/agent-bridge-cli.ts",
    "nats/agent-bridge-mcp": "src/nats/agent-bridge-mcp.ts",
    "workflow/vault-digest/run-vault-digest": "src/workflow/vault-digest/run-vault-digest.ts",
    "workflow/vault-digest/cli": "src/workflow/vault-digest/cli.ts",
    "plugin/index": "src/plugin/index.ts",
    "hitl/label-studio": "src/hitl/label-studio.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  external: [/^clawql-/, "cbor", "debug", "express", "express-rate-limit"],
});

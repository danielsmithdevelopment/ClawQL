/**
 * Decides what happens to each published command. The commands themselves always come from
 * the pages. This file holds only patterns.
 *
 * The first match wins and the "not run" rules come first. A command that matches nothing
 * fails the check, so a new kind of command is never run or skipped without a decision here.
 */
export const DEPENDS = "It needs an earlier command on the page that is not run here.";

const FILL_IN = [
  /<[a-z…][^<>|]*>|…|\.\.\.|\{[a-z]+Id\}/i,
  /YOUR[_-]|\byour-|0xYour|_xxx\b|\bxxx\b|-x{4,}|\/path\/to\/|\/absolute\/path\//i,
  /\b(?:POD_NAME|NODE_NAME|ACCOUNT_ID|REQUEST_ID|OPERATION_ID|TASK_ID|DOCUMENT_ID|NODE_ID|TARGET_VERSION|REVISION|UUID|MY_NAMESPACE|MY_QUEUE)\b/,
  /\bvk_abc123\b|"\$CLAWQL_OBSIDIAN_VAULT_PATH"/,
];

export const NOT_RUN = [
  {
    id: "destructive",
    reason: "It deletes data or removes an installation.",
    match: [
      /\brm -rf\b|\bDROP DATABASE\b|\bhelm uninstall\b|\bkubectl\b.*\bdelete\b|-X DELETE\b/,
      /\bgdpr\/erasure\b|\bmemory\/prune\b|\bpayments org (?:suspend|remove)\b/,
    ],
  },
  {
    id: "kubernetes",
    reason: "It needs a Kubernetes cluster.",
    match: [
      /^(?:kubectl|vault|nats) /,
      /^helm (?:upgrade|install|rollback|history|repo|search|show)\b/,
      /\bmake (?:local-k8s-up|operator-\w+|deploy-k8s)\b/,
      /^bash scripts\/kubernetes\//,
      /https?:\/\/[\w-]+\.localhost\b/,
      /^npm run nats:/,
      /^bash scripts\/dev\/smoke-nats-idp-webhooks\.sh/,
      /^(?:npx -p clawql-mcp )?(?:clawql|ontologiql) operator status/,
    ],
  },
  {
    id: "containers",
    reason: "It starts containers from images that this check does not download.",
    match: [/^docker\b/, /^npm run compose:/, /bootstrap\.sh$/],
  },
  {
    id: "stack",
    reason:
      "It calls a service that only the full Kubernetes or Docker setup on the same page provides.",
    page: /\/(?:design\/operator-target-architecture|deployment\/operations-guide|getting-started\/for-teams)\/$/,
    match: [/^curl /, /\b(?:clawql|ontologiql) gateway status$/],
  },
  {
    id: "production",
    reason: "It calls a live production address.",
    match: [
      /\bcloud\.(?:clawql|ontologiql)\.com\b/,
      /\b(?:clawql|ontologiql)\.com\/install\b/,
      /\bcharts\.clawql\.com\b/,
    ],
  },
  {
    id: "fill-in",
    reason: "The reader must fill in their own value first.",
    match: FILL_IN,
  },
  {
    id: "own-file",
    reason: "It reads a file that the reader must supply.",
    match: [
      /--sbom sbom\.cdx\.json\b/,
      /--payload \.\/payment\.json\b/,
      /\breleases\/v[\d.]+\/manifest\.json\b/,
      /^CLAWQL_SPEC_PATH=/,
    ],
  },
  {
    id: "own-service",
    reason: "It needs a server or database that the reader must already have running.",
    match: [
      /^export \w*(?:DATABASE_URL|AUDIT_STORE)=postgres/,
      /^(?:npx )?mcp-api-adapter .*(?:--mcp-url|--grpc-address)\b/,
      /^node docs\/examples\/mcp-api-adapter\/clawql-with-trace\.mjs$/,
      /^export CLAWQL_SYNC_AUTO\w*=1$/,
    ],
  },
  {
    id: "depends",
    reason: DEPENDS,
    match: [
      /\b(?:127\.0\.0\.1|localhost):(?:8222|4222|8090|8787|9876)\b/,
      /^\.\/my-cli /,
      /^cd \/tmp\/celld-/,
      /\b(?:clawql|ontologiql) sources remove\b/,
      /\/flag_artifact_gold_keys\.py /,
    ],
  },
  {
    id: "slow",
    reason: "It rebuilds the whole repository. The build jobs in CI cover that build.",
    match: [
      /^npm run build$/,
      /^npm run benchmark:executor-comparison/,
      /^npm run build -w clawql-merkle -w clawql-core -w mcp-api-adapter -w clawql-audit$/,
    ],
  },
  {
    id: "options",
    reason: "It lists the possible options. It is not one command to run.",
    match: [/\[-{0,2}[a-z][^\]]*\]/, /^(?:clawql|ontologiql) .*\w ?\| ?\w/],
  },
  {
    id: "mac",
    reason: "It needs a Mac.",
    match: [
      /\b(?:clawql|ontologiql) sandbox\b/,
      /^open http/,
      /^(?:ifconfig|route -n|arp|ping|\/usr\/bin\/nc) ?/,
    ],
  },
  {
    id: "own-machine",
    reason: "It connects to a private machine that belongs to the reader.",
    match: [/^ssh /, /^\/usr\/local\/bin\/bootstrap-/],
  },
  {
    id: "account",
    reason: "It needs a real account or key with another company.",
    match: [
      /\b(?:clawql|ontologiql) sync (?:push|pull|status)\b/,
      /\b(?:clawql|ontologiql) payments stripe\b/,
      /\b(?:clawql|ontologiql) payments org\b/,
      /\b(?:clawql|ontologiql) inference (?:complete|finetune|pipeline run)\b/,
      /^curl .*\/v1\/chat\/completions\b/,
      /^(?:pulumi|packer) /,
      /\bcelld (?:deploy|diagnose|cell|kv|queue|--bucket)\b/,
      /^bash scripts\/deploy\//,
    ],
  },
  {
    id: "agent-app",
    reason: "It opens another company's agent app, which must be installed and signed in.",
    match: [
      /\b(?:clawql|ontologiql) (?:codex|claude|cursor|opencode)\b/,
      /^openclaw /,
      /^(?:CLAWQL_OPENCLAW_BOOTSTRAP_TOOLS_ONLY=1 )?npm run smoke:openclaw-bootstrap$/,
    ],
  },
  {
    id: "download",
    reason: "It downloads from the internet, and the test environment has no network.",
    match: [
      /^(?:npm (?:ci|install|i)|git clone|git pull|git checkout)\b/,
      /^npm pack$/,
      /\bcelld\.dev\/install\.sh\b/,
      /^gh /,
      /server-everything\b/,
      /\bpanguard-mcp-proxy\b/,
      /\bsources (?:add|propose) https?:/,
      /^CLAWQL_(?:SPEC|DISCOVERY)_URL=/,
      /^npm run fetch-provider-specs$/,
      /^BENCHMARK_LIVE=1 /,
      /^node scripts\/gateway-smoke\.mjs$/,
    ],
  },
  {
    id: "other-tool",
    reason: "It needs another project's program that is not part of this repository.",
    match: [
      /^pnpm /,
      /^celld\b/,
      /\/\.well-known\/celld\//,
      /^rift\b/,
      /^STREAMS_CELLD_SMOKE_REQUIRED=1 /,
      /\bstreams celld (?:dev|deploy)\b/,
      /^grpcurl /,
    ],
  },
  {
    id: "hardware",
    reason: "It needs a camera, a printer or a display.",
    match: [/\/dev\/(?:video|usb)/, /--output hdmi\b|--qr-output hdmi\b/],
  },
];

export const RUN = [
  {
    mode: "setup",
    match: [/^export /, /^alias /, /^cd /, /^mkdir /, /^[A-Z][A-Z0-9_]*=(?:"[^"]*"|\S*)$/],
  },
  {
    mode: "server",
    match: [
      /\bclawql-mcp-http$/,
      /\binference serve\b/,
      /^npx clawql-inference$/,
      /^(?:PORT=\d+ )?npm run start:http$/,
    ],
  },
  {
    mode: "stdio",
    match: [/^(?:[A-Z_]+=\S+ )*npx (?:-y |-p clawql-mcp )?clawql-mcp$/],
  },
  {
    // These ask questions. Answer them as a new user does, and require the closing message,
    // because a prompt that gets no answer can end the program with exit code 0.
    mode: "interactive",
    match: [/\b(?:clawql|ontologiql) (?:init|onboard) --interactive$/],
    answers: [],
    expect: /init complete|smoke:execute/,
  },
  {
    mode: "interactive",
    match: [/\b(?:clawql|ontologiql) sync init --interactive$/],
    answers: ["", "docs-check-bucket"],
    expect: /Team sync configured/,
  },
  {
    mode: "interactive",
    match: [/\b(?:clawql|ontologiql) secrets set \w+$/],
    answers: ["docs-check-not-a-secret"],
    expect: /saved/,
  },
  {
    // These run until stopped, and have no address to ask.
    mode: "worker",
    match: [/\b(?:clawql|ontologiql) inference pipeline worker$/],
  },
  {
    mode: "run",
    match: [
      /^(?:[A-Z_]+=\S+ )*(?:npx -p clawql-mcp )?(?:clawql|ontologiql) /,
      /^(?:npx )?clawql-release /,
      /^(?:CLAWQL_RELEASE_DRY_RUN=1 )?node /,
      /^npx vitest run /,
      /^npm run /,
      /^make /,
      /^bash docs\/examples\//,
      /^scripts\/dev\//,
      /^SMOKE_HELM_ONLY=1 /,
      /^helm (?:template|version)\b/,
      /^curl .*\b(?:127\.0\.0\.1|localhost):\d+\//,
      /^(?:cp|printf) /,
      /^\.\/scripts\//,
      /^npx mcp-api-adapter |^mcp-api-adapter |^\.\/my-cli /,
      /^python3 /,
    ],
  },
];

const hits = (rule, page, text) =>
  (!rule.page || rule.page.test(page)) && rule.match.some((re) => re.test(text));

export function decide(page, text) {
  const skip = NOT_RUN.find((rule) => hits(rule, page, text));
  if (skip) return { mode: "not-run", reason: skip.reason, rule: skip.id };
  const run = RUN.find((rule) => hits(rule, page, text));
  if (!run) return { mode: "undecided" };
  const step = { mode: run.mode };
  if (run.mode === "server") step.port = Number(/(?:\bPORT=|--port )(\d+)/.exec(text)?.[1] ?? 8080);
  // The page shows one of these for each storage company. A reader follows only one.
  if (/ sync init\b/.test(text)) step.reset = ".ClawQL/sync.json";
  if (run.mode === "interactive") Object.assign(step, { answers: run.answers, expect: run.expect });
  return step;
}

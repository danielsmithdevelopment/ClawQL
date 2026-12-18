# Cloud Agent Chat privacy suite (Track E4)

Turns the [never-build list](../../../docs/release/cloud-agent-chat-never-build.md)
into a release gate.

## What runs today

1. **Binary/string scan** — Agent Chat dashboard sources + `packages/clawql-agents/dist`
   for credential-path markers, third-party cockpit imports, Full access / allow-always
   (sources), and baked-in telemetry endpoint hosts.
2. **Decoy credential path probe** — builds a temporary `HOME` with Claude/Codex-shaped
   decoys (`DECOY_NOT_A_SECRET`), runs inventory only with agents/runner disabled, and
   asserts zero opens via a Node fs-audit preload. Uses `strace` openat audit when
   installed; otherwise skips strace with a clear message (fs-audit still hard-fails).
3. **Netns smoke (phased)** — optionally wraps the inventory probe in `c15-netns-enter.sh`.
   Full install → launch → multi-agent session → quit packet capture is not claimed yet.

## Run

```bash
npm run test:agent-chat-privacy
```

Results publish to `docs/release/agent-chat-privacy-suite-results.md` (beside release notes)
unless `CLAWQL_PRIVACY_SUITE_OUT` overrides the path.

`scripts/release/git-release-tag.sh` refuses to tag when this suite is red.

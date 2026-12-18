# Cloud Agent Chat — overnight decisions (2026-12-17)

This log is for morning review. Each item is a choice made so overnight work could proceed without waiting.

## Intent

1. Harvest behavior. Do not fork a third-party cockpit, and do not paste its source.
2. The harvested behavior is shown in ClawQL Cloud Agent Chat. The interface is ClawQL's.
3. Overnight scope is a first vertical slice: fail-closed permissions, the Cloud chat surface, an org session journal, an honest launch path, a never-build list, tests, and a pull request. Full parity with other coding cockpits is out of scope.

## Branch

Work is on `cursor/cloud-agent-chat-harvest-f7e8`, created from `origin/main` at `72b5adc33`. The pull request targets `main` so the diff is only this slice. The Cloud Agent's default base branch for this run is a later behavioral-matrix branch; that base would mix unrelated commits into the review.

## Permissions

`packages/clawql-agents/src/acp/client.ts` answered a missing `onPermission` handler with `allow-once`. That is now `reject-once`.

Why: ADR 0017 and the enterprise fail-closed rule both require a refusal when nobody is there to approve. An explicit handler can still return `allow-once` after a person approves.

Cloud Agent Chat supplies that handler. The handler parks the request on the session journal and on Review, then waits. Timeout without a person decision still resolves as `reject-once`.

Passkey was not required for this coding-agent permission in the first overnight slice. Mandate Review approvals still required a passkey. A later Track B3 slice binds high-tier Agent Chat allow-once to the same WebAuthn challenge as mandate Review (`argumentDigest`). Parked **decisions** are journal-backed; a console process restart still ends the `local_fallback` ACP child (see launch readiness L5).

## Cloud surface

`/agent-chat` is a managed-console route. It does not call the self-hosted `/api/agent/chat` demo reply.

If the official Cursor ACP binary is absent, sending a message stores the operator text and a status message that names the missing CLI. It does not make up a model answer. Self-hosted demo reply behavior is unchanged.

## Sessions

The live Sessions loader previously returned an empty list. It now reads the org journal under `Dashboard/agent-sessions.json` (org-scoped when multi-tenant).

The launch lock said Sessions stay hidden until an org-scoped backend exists. That backend now exists, so Sessions returns to launch nav with an honest empty state for a new org. This matches the Memory precedent: empty is allowed once the store is real. Skills, Gateway, and Automations stay hidden.

Usage "Included" copy now names Agent Chat and Sessions because those surfaces are in launch nav.

## Launch path

Official CLI inventory follows the existing onboarding binaries: `claude` / `claude-code`, `codex`, `cursor`, `opencode`. Cursor ACP spawn uses `agent` with argument `acp`, which is the spawn already defined for ADR 0017.

The first overnight slice started a turn only when Cursor's `agent` binary was on `PATH`. Later the same day the picker and launch path were extended to the official ACP commands for Claude Code, Codex, OpenCode, Pi, Grok Build, Antigravity, and Gemini CLI. An agent is started only through that official command. A missing login stays a blocked session with the agent's own reason.

The inventory checks executable names on `PATH`. It does not open credential files.

The working directory for a turn is an empty folder under the org home, `Dashboard/agent-workspaces/<sessionId>/`, not the monorepo root.

ACP child environment filtering in `clawql-agents` stays in force.

## Runner boundary

The enterprise runner is not in this repository and was not cloned. Cloud Agent Chat is a console view and journal. It does not become a second runner.

## Privacy

A never-build list and a unit guard cover Cloud Agent Chat source. The guard fails if those files mention credential-file names, third-party cockpit imports, or a Full access default.

A privacy suite later became a release-tag hard gate with **partial** coverage (see [`agent-chat-privacy-suite-results.md`](./agent-chat-privacy-suite-results.md)). Full network-namespace capture across install → launch → multi-agent session → quit is still not claimed.

## Host

Cloud Agent Chat is a web page. Replacing Electron with Tauri is deferred.

## Review and Sessions relationship

Sessions shows governance status from the journal (`Waiting on a person`, `Blocked call`, `Running`, `Idle`). Code diffs are not merged into mandate Review.

## What this slice does not do

- It does not claim a live coding agent on a machine that has no official CLI.
- It does not unhide Skills, Gateway, or Automations.
- It does not change self-hosted Agent Chat.
- It does not add telemetry.
- It does not auto-approve tool use.

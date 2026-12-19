# Cloud Agent Chat — never-build list

These stay out of ClawQL Cloud Agent Chat.

1. Forking another product's repository. Copying an open-source file is allowed only after an ADR names the files, the commit, and the notices, and the license header stays on the file. See ADR 0025.
2. Reading another application's credential files, keychains, or token caches. Official CLIs keep their own logins.
3. Reusing another product's OAuth tokens to drive that product's models.
4. A Full access default that auto-approves tool use. Approval is required. A missing permission handler rejects.
5. Made-up agent replies when an official CLI is missing or a turn fails.
6. Requiring the desktop app for Cloud Agent Chat.
7. Rebuilding the enterprise runner inside the console.
8. Telemetry from a self-hosted install.
9. Unhiding Skills, Gateway, or Automations as part of this slice.
10. Collapsing code-diff review into mandate Review.

## How this is enforced

| Layer                                                                                    | What it covers                                                                                                                                                                                                                                      | What it does not (yet)                                                                                                              |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Unit guard `apps/dashboard/src/lib/managed/agent-chat-privacy.test.ts`                   | Cloud Agent Chat source strings: credential-file names, third-party cockpit import markers, Full access / allow-always                                                                                                                              | Runtime opens, network egress, packaged dist                                                                                        |
| Privacy suite `scripts/security/agent-chat-privacy/` (`npm run test:agent-chat-privacy`) | Extended binary/string scan over Agent Chat sources + `clawql-agents` dist; decoy Claude/Codex-shaped credential files under a temp `HOME` with inventory-only probe (agents disabled) and fs-audit / optional strace; results beside release notes | Full netns capture across install → launch → multi-agent session → quit                                                             |
| Release tag hard gate `scripts/release/git-release-tag.sh`                               | Refuses `v*` tags while the privacy suite is red                                                                                                                                                                                                    | Publishing a GitHub Release asset automatically (committed results file + CI artifact cover the "beside release notes" requirement) |

Decoy fixtures use obviously fake values (`DECOY_NOT_A_SECRET`). Official CLIs keep their own logins; ClawQL must not open those paths when agents are disabled.

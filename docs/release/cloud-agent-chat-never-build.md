# Cloud Agent Chat — never-build list

These stay out of ClawQL Cloud Agent Chat.

1. A wholesale copy of another product's cockpit source. Behavior may be reimplemented in ClawQL's interface. Copying source needs a later ADR that names files, commit, and notices.
2. Reading another application's credential files, keychains, or token caches. Official CLIs keep their own logins.
3. Reusing another product's OAuth tokens to drive that product's models.
4. A Full access default that auto-approves tool use. Approval is required. A missing permission handler rejects.
5. Made-up agent replies when an official CLI is missing or a turn fails.
6. Requiring the desktop app for Cloud Agent Chat.
7. Rebuilding the enterprise runner inside the console.
8. Telemetry from a self-hosted install.
9. Unhiding Skills, Gateway, or Automations as part of this slice.
10. Collapsing code-diff review into mandate Review.

The unit guard in `apps/dashboard/src/lib/managed/agent-chat-privacy.test.ts` checks Cloud Agent Chat files for credential-file names, third-party cockpit import markers, and a Full access default.

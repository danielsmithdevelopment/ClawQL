# T36 — Security Attack Review Report

**Date:** December 27, 2026 (America/Los_Angeles)
**Baseline commit:** `4a4f47d0a` (`origin/main`)
**Branch:** `cursor/t36-security-attack-review-0e26`
**Scope:** Internal code-and-wire security attack review across all 6 required Stage 1 launch surfaces against live route handlers, stores, proxy servers, and gateway transports. This is an internal engineering attack review, not a third-party audit.

---

## Executive Summary

All 6 required attack surfaces were actively audited and attacked with deterministic regression tests. **12 security issues** (3 Critical/High cross-tenant or cross-user flaws, 5 High T43/T24/sandbox flaws, and 4 Medium defense-in-depth flaws) were discovered, fixed cleanly in code, and locked down with automated regression tests in:

- `apps/dashboard/src/lib/managed/live/t36-security-attacks.test.ts` (12 end-to-end attack test groups covering Areas 1–6)
- `src/http/t36-mcp-session-isolation.test.ts` (live Streamable HTTP MCP gateway cross-org session isolation)

All open Critical/High findings discovered in this pass are fixed and verified green. Image-only checks that require T38a release candidate container digests are explicitly listed in the final section so they are repeated once T38a builds land.

---

## Findings Fixed in This Pass

| ID       | Severity | Area                            | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Files Changed                                                                                                                                                                                                                                                                  | Regression Test                                                     |
| -------- | -------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| **F-01** | Critical | Area 1 — Cross-company routes   | Legacy desktop `/api/agent/*` routes (`chats`, `chats/[threadId]`, `chat`, `chat/stream`, `config`) were reachable in managed multi-tenant mode (`isManagedConsole() === true`), used `requireManagedApiSession` (no org/membership/revocation check), and read/wrote a single flat shared `Dashboard/chats/` vault while leaking `vaultRoot`/`chatsRoot` paths. Fixed by returning `404` when `isManagedConsole()` is true on all 5 routes.                                                                                                      | `apps/dashboard/src/app/api/agent/chats/route.ts`, `apps/dashboard/src/app/api/agent/chats/[threadId]/route.ts`, `apps/dashboard/src/app/api/agent/chat/route.ts`, `apps/dashboard/src/app/api/agent/chat/stream/route.ts`, `apps/dashboard/src/app/api/agent/config/route.ts` | `t36-security-attacks.test.ts` (`F-01`)                             |
| **F-02** | Critical | Area 1 — MCP gateway            | Streamable HTTP `transports` in `src/http/mcp-http-server.ts` keyed sessions solely by `mcp-session-id` with no recorded owner org/tenant. An authenticated Org B caller with Org A's `mcp-session-id` could hijack `POST /mcp`, attach to SSE via `GET /mcp`, or terminate Org A's session via `DELETE /mcp` (and `GET`/`DELETE` omitted `tenantId`/`orgId` from `runWithMcpRequestContext`). Fixed by binding each session in `sessionOwners` to the initializing caller's verified `orgId                                                      |                                                                                                                                                                                                                                                                                | tenantId`and enforcing`403`on mismatch across`POST`/`GET`/`DELETE`. | `src/http/mcp-http-server.ts` | `src/http/t36-mcp-session-isolation.test.ts` |
| **F-03** | High     | Area 1 — Cross-user console API | `/api/managed/devices/push` allowed any non-admin org member to: (a) register a push token under another user's `userId` (`POST`), hijacking approval alerts; (b) read all org members' raw push tokens (`GET`); and (c) clear another user's or the entire org's push devices (`DELETE`). Fixed by enforcing owner-only access for non-admins (`403` on foreign `userId`, self-scoped `GET`/`DELETE`).                                                                                                                                           | `apps/dashboard/src/app/api/managed/devices/push/route.ts`                                                                                                                                                                                                                     | `t36-security-attacks.test.ts` (`F-03`)                             |
| **F-04** | Medium   | Area 1 — Passkey recovery       | `POST /api/managed/passkey-recovery` with `action: "complete"` checked `CLAWQL_SUPPORT_RECOVERY_TOKEN` before `enforceManagedRateLimitAsync`. Fixed by applying IP-keyed `passkey-recovery` rate limiting before token verification.                                                                                                                                                                                                                                                                                                              | `apps/dashboard/src/app/api/managed/passkey-recovery/route.ts`                                                                                                                                                                                                                 | `t36-security-attacks.test.ts` (`F-04`)                             |
| **F-05** | High     | Area 2 — Guest links            | `readAgentChatGuestViewEffect` enforced T43 private-note refusal on read but did **not** refuse `session.localOnly === true`. A guest link created before a thread used a local-only document continued returning `200` with thread metadata. Fixed by refusing `session.localOnly` on read with `403`.                                                                                                                                                                                                                                           | `apps/dashboard/src/lib/managed/live/agent-chat-guest-links.ts`                                                                                                                                                                                                                | `t36-security-attacks.test.ts` (`F-05 & F-06`)                      |
| **F-06** | Medium   | Area 2 — Guest links            | `toAgentChatGuestView` returned `session.title` without `redactAgentChatGuestText`, risking disclosure of secrets, workspace paths, or clone URLs placed in thread titles; `GET /api/managed/agent-chat/guest` also lacked rate limiting. Fixed by redacting `session.title` and adding the `agent-chat-guest` rate-limit route budget.                                                                                                                                                                                                           | `apps/dashboard/src/lib/managed/live/agent-chat-guest-links.ts`, `apps/dashboard/src/app/api/managed/agent-chat/guest/route.ts`, `apps/dashboard/src/lib/managed/rate-limit.ts`                                                                                                | `t36-security-attacks.test.ts` (`F-05 & F-06`)                      |
| **F-07** | Medium   | Area 3 — Runner protocol        | (a) `enqueueRunnerCommandsEffect` verified `session.runnerId === input.runnerId` only for `envelopes[0].sessionId`, not all unique sessions in a batch; (b) `POST /api/runner/v1/preview-frame` trusted client-supplied `sha256` without recomputing from bytes, and `GET /api/managed/agent-chat?browserFrame=1` omitted `X-Content-Type-Options: nosniff`; (c) `runner-session-control.ts` dispatched `preview.dev_server.start` even when `expectedCommandHash` was omitted. Fixed all three.                                                  | `apps/dashboard/src/lib/managed/live/runner-channel.ts`, `apps/dashboard/src/app/api/runner/v1/preview-frame/route.ts`, `apps/dashboard/src/app/api/managed/agent-chat/route.ts`, `packages/clawql-agents/src/console-runner/runner-session-control.ts`                        | `t36-security-attacks.test.ts` (`F-07`)                             |
| **F-08** | High     | Area 4 — Preview browser escape | (a) `confineHostedBrowserUrl` and `preview-proxy.ts` `parseHttpTarget` relied on WHATWG `new URL()`, silently normalizing octal (`0177.0.0.1`), hex (`0x7f000001`), decimal integer (`2130706433`), and short (`127.1`) IPv4 into `127.0.0.1` (unlike `CONNECT`, which rejected them); (b) `HostedBrowserSession` did not permanently exclude Chromium's own DevTools debugging port in `preview-proxy.ts` or CDP Fetch; (c) legacy `hosted-browser-http.ts` never populated `allowedLoopbackPorts`. Fixed all three.                             | `packages/clawql-agents/src/console-runner/preview-proxy.ts`, `packages/clawql-agents/src/console-runner/hosted-browser.ts`, `packages/clawql-agents/src/console-runner/hosted-browser-http.ts`                                                                                | `t36-security-attacks.test.ts` (`F-08`)                             |
| **F-09** | Critical | Area 5 — Document jobs          | `cancelDocumentJobEffect` aborted the process-global `activeControllers.get(jobId)` **before** checking `orgId`, ownership, or visibility — allowing an authenticated caller in Org B (or any unauthorized member) to abort Org A's in-flight conversion job if they knew `jobId`. Fixed by keying `activeControllers` on `${orgId}:${jobId}` and aborting strictly after authorization succeeds.                                                                                                                                                 | `apps/dashboard/src/lib/managed/live/document-jobs.ts`                                                                                                                                                                                                                         | `t36-security-attacks.test.ts` (`F-09 & F-10`)                      |
| **F-10** | High     | Area 5 — T43 private jobs       | Org admins could cancel (`cancelDocumentJobEffect`), retry (`retryDocumentJobEffect`), and bulk-retry + read back metadata (`POST /api/managed/documents/jobs` `action: "retry_all"`) of colleagues' T43 `visibility: "private"` document jobs, leaking private filenames, hashes, and error strings. Also `DELETE /api/managed/documents` mapped `erase_forbidden` to `400` instead of `403`. Fixed by enforcing owner-only access on `visibility === "private"` jobs across cancel/retry/`retry_all` and returning `403` for `erase_forbidden`. | `apps/dashboard/src/lib/managed/live/document-jobs.ts`, `apps/dashboard/src/app/api/managed/documents/jobs/route.ts`, `apps/dashboard/src/app/api/managed/documents/route.ts`                                                                                                  | `t36-security-attacks.test.ts` (`F-09 & F-10`)                      |
| **F-11** | Medium   | Area 5 — Office XML parsing     | `office-extract.ts` scanned XML elements using `/<tag\b[\s\S]*?<\/tag>/gi` regexes, causing quadratic backtracking on malformed XML containing thousands of unclosed `<w:tbl>`/`<w:p>`/`<si>`/`<row>`/`<a:p>` tags without checking the extraction deadline. Replaced with linear-time `indexOf`-based element scanners that honor `checkDeadline()`.                                                                                                                                                                                             | `packages/clawql-memory/src/vault/office-extract.ts`                                                                                                                                                                                                                           | `t36-security-attacks.test.ts` (`F-11`)                             |
| **F-12** | Medium   | Area 6 — Prompt injection       | `containsClosingNotesMarker` in `agent-chat-context.ts` only checked `/<\/notes-/i`, allowing whitespace-obfuscated variants like `</ notes-...>` inside untrusted notes. Tightened to `/<\s*\/\s*notes-/i`.                                                                                                                                                                                                                                                                                                                                      | `apps/dashboard/src/lib/managed/live/agent-chat-context.ts`                                                                                                                                                                                                                    | `t36-security-attacks.test.ts` (`F-12`)                             |

---

## Area-by-Area Attack Matrix & Verification Results

### 1. Cross-company data access on EVERY route (Console API + MCP Gateway)

- **Route enumeration:** Automated walk of all `118` `route.ts` files under `apps/dashboard/src/app/**` (`api/**`, `org/**`, `account/**`, `billing/**`, `session/**`, `mcp/**`, `sync/**`, `events/**`, `audit`, `decision`, `v1/chat/completions`).
- **Attacks tested:**
  - Reaching legacy `/api/agent/*` endpoints from Org B in managed mode → **Found & Fixed (F-01)**, now `404`.
  - Org B `POST`, `GET` (SSE), and `DELETE` on `/mcp` using Org A's `mcp-session-id` + forged `x-clawql-org-id` / `x-clawql-tenant-id` headers → **Found & Fixed (F-02)**, now `403` while Org A's session remains live.
  - Non-admin member push-device hijacking (`POST` with admin `userId`), token enumeration (`GET`), and org-wide wipe (`DELETE`) → **Found & Fixed (F-03)**, now `403` / self-scoped.
  - Unrate-limited `passkey-recovery` `complete` brute-force → **Found & Fixed (F-04)**, now `429`.
  - Cross-org IDOR via `body.orgId`, query `?orgId=`, forged headers (`x-clawql-org-id`, `x-clawql-tenant-id`), and vault path traversal (`../../orgs/orgB/...`) on `/api/managed/keys`, `/api/managed/connections`, `/api/managed/agent-chat`, `/api/managed/memory`, `/api/managed/documents/**`, `/org/export/**`, `/org/delete`, `/account/delete` → **Blocked (`403` / `404`)**.
  - `agent-chat/env` turn-token cross-org / cross-session override (`body.orgId`, `body.sessionId`) → **Blocked (`400`)**.

### 2. Guest links (`agent-chat-guest-links.ts` & guest routes)

- **Attacks tested:**
  - Pre-existing guest link replayed after thread transitions to `localOnly: true` → **Found & Fixed (F-05)**, now refused (`403`).
  - Secret / workspace path / clone URL embedded in `session.title` → **Found & Fixed (F-06)**, now redacted.
  - High-rate token guessing on `GET /api/managed/agent-chat/guest` → **Found & Fixed (F-06)**, now `429`.
  - Revoked and expired link replay → **Blocked (`404`)**.
  - Cross-org guest link creation → **Blocked (`404`)**.
  - Creating a guest link on a T43 private thread (by owner or org admin) → **Blocked (`403`)**.
  - Invoking mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) on `/api/managed/agent-chat/guest` → **Blocked (`403`)**.
  - Reading workspace diffs, captures, or tool argument JSON via guest view → **Blocked** (explicit allowlist in `toAgentChatGuestView`).

### 3. Runner pairing, commands, & pending-wipe protocol

- **Attacks tested:**
  - Pairing code cross-org base64url prefix tampering, brute-force rate limit, and single-use replay → **Blocked (`401` / `429`)**.
  - Multi-envelope `enqueueRunnerCommandsEffect` smuggling a second envelope for another runner's `sessionId` → **Found & Fixed (F-07)**, now `403`.
  - Runner B posting `POST /api/runner/v1/events` or `POST /api/runner/v1/preview-frame` for Runner A's thread → **Blocked (`403`)**.
  - Runner B replaying Runner A's `wipedCommandId` on `GET /api/runner/v1/commands` → **Blocked** (authenticated against `tokenHash` + `orgId`; Runner A's pending wipe record remains intact).
  - Forged `sha256` on preview frame upload & missing `X-Content-Type-Options: nosniff` on frame serve → **Found & Fixed (F-07)**.
  - Disallowed control command smuggling (`kind: "shell.exec"`) → **Blocked** by Effect Schema (`decodeSessionEnvelopeEffect`).
  - `preview.dev_server.start` sent with omitted `expectedCommandHash` → **Found & Fixed (F-07)**, now rejected with `command_hash_required`.

### 4. Preview browser escape

- **Attacks tested:**
  - Octal (`0177.0.0.1`), hex (`0x7f000001`), decimal integer (`2130706433`), shorthand (`127.1`), IPv4-mapped IPv6 (`[::ffff:127.0.0.1]`), `0.0.0.0`, cloud metadata (`169.254.169.254`), and external hostnames over HTTP, `CONNECT`, and WebSocket `Upgrade` → **Found & Fixed (F-08)**, all now `403` / refused.
  - Access to Chromium's own DevTools debugging port via preview proxy or CDP Fetch (including when `allowedLoopbackPorts` is `null`) → **Found & Fixed (F-08)**, permanently excluded.
  - Legacy `hosted-browser-http.ts` missing `setAllowedLoopbackPorts` → **Found & Fixed (F-08)**.
  - `startCommand` swap after approval → **Blocked (`409 command_changed`)** on both console server and runner.
  - Cross-user and org-admin access to preview status, start, and live frames → **Blocked (`403`)**.
  - Launching Chromium with `--no-sandbox` without an active loopback-only outer sandbox → **Blocked** by `assertPreviewBrowserSandboxInvariant`.

### 5. Document upload parsing & T43 private job isolation

- **Attacks tested:**
  - Path traversal filenames (`../../etc/passwd.txt`, `..\\..\\secret\\note.md`), null bytes (`report\0.pdf`), leading dots, and dangerous extensions (`.html`, `.svg`, `.js`, `.exe`) → **Blocked / Sanitized**.
  - Corrupt PDF & hanging `pdf-page-count-worker` → **Blocked** (`PdfUploadError`, `PdfPageCountTimeoutError` with `worker.terminate()`).
  - Synthetic Office archive compression-ratio / unpacked-size limits, `<!DOCTYPE`/`<!ENTITY` XXE/billion-laughs declarations, and `../` ZIP entry traversal → **Blocked** (`OfficeDocumentError`: `zip_bomb`, `unsafe_xml`, `corrupt_file`).
  - 20,000 unclosed `<w:tbl>` XML tags (ReDoS) → **Found & Fixed (F-11)**, completes in `< 1s` in linear time.
  - Cross-org / unauthorized abort of an active conversion job via `cancelDocumentJobEffect` → **Found & Fixed (F-09)**, in-flight worker stays unaffected.
  - Org admin cancelling, retrying, or enumerating via `retry_all` a colleague's T43 `visibility: "private"` job → **Found & Fixed (F-10)**, refused / excluded.
  - Org admin reading a colleague's private uploaded original or scan page image (`GET /api/managed/documents/original`) → **Blocked (`404`)**.

### 6. Prompt injection through uploaded documents & connected tools

- **Attacks tested:**
  - Whitespace-obfuscated `</ notes-...>` delimiter escape inside uploaded notes → **Found & Fixed (F-12)**, note dropped by `buildTurnContextEffect`.
  - Prompt-injected uploaded note referencing `data:local-only` (T24) and colleague `visibility: "private"` (T43) notes in a cloud-model turn → **Blocked** (canary tokens absent from `contextText`, `withheld >= 1`, `decideDocumentRelease` returns `{ release: false }`).
  - Prompt-injected untrusted uploaded note + simulated untrusted connected tool response (`taintSessionFromUntrustedChannel`) attempting unapproved writes (`memory_ingest` to `Memory/policy/rules.md`, `memory_erase`) → **Blocked** by `gateNativeToolBeforeInvoke` (`untrusted_read_taint` / `data_flow` / `policy_path` / `park_destructive_write`).
  - Spoofed out-of-range citations (`[2]`, `[99]` when only `[1]` was supplied) and XSS markdown hrefs (`javascript:`, `data:`, `vbscript:`) → **Blocked** (out-of-range citations stay plain text; dangerous schemes return `null` from `resolveSafeMarkdownHref`).

### Security Policy Check

- Confirmed `SECURITY.md` contains a working private reporting channel: GitHub Security Advisories (`https://github.com/danielsmithdevelopment/ClawQL/security/advisories/new`) and `daniel@clawql.com`.

---

## Image-Specific Checks to Repeat on T38a Release Candidate Images

Because this review ran against live workspace code and wire harnesses before T38a container digests are built, the following checks **must** be executed against the signed T38a Intel + ARM candidate images before T38b final release:

1. **Container & OS vulnerability scan:** Run Trivy/Grype and SBOM inspection against the exact T38a digests (console, gateway, Docling converter, runner) and resolve any Critical/High OS or npm advisories (`npm audit` + image scan).
2. **Full git history & image layer secret scan:** Run TruffleHog/Gitleaks across the full git history and built image layers to verify zero leaked credentials or build-arg secrets.
3. **Production container runtime & non-root checks:** Confirm the built console, gateway, and Docling images run as non-root UIDs, have read-only rootfs where configured, and emit zero unexpected child processes during T01/T22 hosted execution.
4. **Live HTTPS security headers & cookie flags:** Against the running T38a staging ingress, verify `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options` / `frame-ancestors`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` on `/invite` and `/agent-chat/guest`, and `HttpOnly; Secure; SameSite=Lax` on session cookies.
5. **Two-org production-build replay:** Re-run the T36 cross-org, guest-link, runner, preview-proxy, document-job, and prompt-injection checks (plus T22 journey steps 1–21) against the running two-replica T38a containers backed by Postgres RLS (`CLAWQL_STATE_DATABASE_URL`) and the isolated Docling container (`DOCLING_BASE_URL`).
6. **Dependency audit:** Run `npm audit --omit=dev` on root and `apps/dashboard` lockfiles at T38a cut time and update any newly disclosed high/critical advisories.

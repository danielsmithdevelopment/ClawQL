# Launch attack review (T36)

**Status: not finished.** This is an internal review by the team that builds the product. It is not a third-party audit.

**Date:** December 27, 2026 (America/Los_Angeles). **Pull request:** [#1975](https://github.com/danielsmithdevelopment/ClawQL/pull/1975).

## How it was done, and what that leaves out

T36 asks for several fresh reviewers, one area each, attacking a running production build with two companies. That is not what happened:

- One agent session did the review and wrote the fixes. Daniel then reviewed the result and found five more problems, listed under [Found in review](#found-in-review).
- Attacks ran against route handlers, stores, the preview proxy, and an HTTP gateway started inside tests. **Nothing here ran against the T38a release candidate images**, which do not exist yet.
- Six areas were attacked. In the other four, only existing automated tests were run again. Each area below says which.

## What was tried, by area

"Attacked" means someone tried to break it in this review. "Existing tests only" means no new attack was tried.

### 1. Between customers: attacked

- Every dashboard `route.ts` is found from the source and called as a hosted production console, with no credential and with a present but invalid one. Any route that does not refuse must be on a short list with a reason (`apps/dashboard/src/route-sign-in-inventory.test.ts`).
- Company B sent company A's ids in the body, query, and headers to keys, connections, chat, and memory, and tried to climb out of its own folder. Refused.
- Company B used company A's MCP session to send, read the stream, and close it. Found and fixed (F-02).
- Shared desktop chat routes were reachable by any signed-in customer. Found and fixed (F-01).

**Not tested:** another company's ids on every route. The inventory proves that unknown callers are refused on every route. It does not prove that a signed-in customer is refused another customer's ids on every route; that was tried only on the routes named above. The inventory also cannot see a route that checks sign-in for most actions but skips one.

### 2. Between people in one company: attacked

- A member and an admin each tried to register a push device for the other, list push tokens, and remove the other's devices. Found and fixed (F-03, R-2).
- A member used a colleague's MCP session, and a second API key used the first key's session. Found and fixed (R-3).
- An admin tried to cancel, retry, and open a colleague's private documents, and to view a colleague's preview browser. Found and fixed for document jobs (F-10); the others were already refused.
- Guest links: replay after revoking, use after the thread becomes local-only, write attempts, and guessing. Found and fixed (F-05, F-06).

**Not tested:** acting as a member on every admin route, and approving your own request.

### 3. Stored credentials: existing tests only

Existing tests passed: one company's secrets are not served to another, hosted mode never falls back to the gateway's own environment, and a removed secret stops being served.

**Not tested:** making the gateway use another company's connection, key, or MCP server on every path. No new attack was tried.

### 4. Runner: attacked in part

- Changed, reused, and wrong-company pairing codes. Refused.
- One runner sending events and preview frames for another runner's thread, and confirming another runner's data wipe. Refused.
- A second runner's thread hidden inside a batch of commands, a false frame checksum, and a dev server start with no approved command. Found and fixed (F-07).
- Preview browser: other ways to write a local address, cloud metadata addresses, tunnels, and the browser's own debugging port. Found and fixed (F-08).

**Not tested:** escaping the project folder, the Mac sandbox, or the terminal on a real Mac; very large messages; T27's container, which is Stage 3. Existing path, git, and sandbox tests passed.

### 5. Documents: attacked

- File names that climb folders, disallowed types, broken PDFs, a PDF reader that hangs, archives that expand hugely, XML entity attacks, and thousands of unclosed tags. Found and fixed for unclosed tags (F-11). That fix damaged text containing the Turkish "İ" (R-1), now fixed.
- Documents telling the model to ignore its rules, write files, or send data out. Writes were blocked. A disguised end-of-notes marker got through; found and fixed (F-12).
- Another company stopping a running conversion. Found and fixed (F-09).

**Not tested:** a live model following a hostile PDF, and the Docling converter against hostile scans.

### 6. Local-only documents: attacked in part

- A cloud model turn, a guest link, and a thread title were checked for text from a local-only document. Guest links found and fixed (F-05).

**Not tested in this review:** links, images, file names, errors, logs, pull requests, and tool calls. Separate T24 tests cover several of these.

### 7. Sign-in: attacked in part

- Repeated guesses of the passkey recovery support token. Found and fixed (F-04).
- Invalid tokens on every route, as in area 1.
- Existing tests passed for reused, expired, and wrong sign-in links, password reset, invitations, and forged roles.

**Not tested:** stolen cookies, sessions after a member is removed, and passkey tricks against a running server.

### 8. Web: attacked in part

- `javascript:`, `data:`, and `vbscript:` links and false source numbers in model answers. Refused.
- Existing tests passed for cross-site requests and open redirects.

**Not tested:** script injection through names, notes, and file names in a real browser; loading the console in a frame; security headers and cookie flags on a deployed address.

### 9. Requests from our server: existing tests only, apart from the preview browser

The preview browser was attacked (area 4). Existing tests passed for the shared address check, custom sources, web fetch, document import, and scheduled checks, including redirects to private addresses.

**Not tested:** a list of every place that accepts a web address, with each one attacked. DNS answers that change between the check and the request were not tried.

### 10. Money: existing tests only

Existing tests passed for false Stripe signatures and for parallel requests against one credit balance.

**Not tested:** getting a paid plan free, passing a plan limit with parallel requests, and replaying a real Stripe event. No new attack was tried.

### Other checks T36 asks for

| Check                          | Result                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Dependencies with known issues | `npm audit --omit=dev` found 0 on December 27, 2026, for the root and `apps/dashboard`. Other packages were not checked.    |
| Secrets in git history         | Not done for the full history. CI scans each change.                                                                        |
| Image scan                     | Not done. Waits for T38a images.                                                                                            |
| Security headers and cookies   | Not done on a deployed address. Waits for T38a images.                                                                      |
| `SECURITY.md` contact          | It lists GitHub private reports and `daniel@clawql.com`. Nobody sent a test message to confirm that either one is answered. |

## Findings

All findings below have a fix and a test. Tests are in `apps/dashboard/src/lib/managed/live/t36-security-attacks.test.ts` unless another file is named.

### Found by the first pass

| ID   | Severity | Problem                                                                                                                                                              |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-01 | Critical | Desktop chat routes shared one folder between all customers. They now answer 404 in hosted mode.                                                                     |
| F-02 | Critical | An MCP session id was enough to use another company's session. Test: `src/http/t36-mcp-session-isolation.test.ts`. The first fix was too weak; see R-3.              |
| F-03 | High     | A member could register a push device for a colleague, read push tokens, and remove everyone's devices. The first fix left admins able to do the first two; see R-2. |
| F-04 | Medium   | Guesses of the recovery support token were not limited.                                                                                                              |
| F-05 | High     | A guest link kept working after its thread used a local-only document.                                                                                               |
| F-06 | Medium   | Guest views showed the thread title without removing secrets, and guesses were not limited.                                                                          |
| F-07 | Medium   | Runner command batches checked only the first thread, frame checksums were trusted, and a dev server could start without an approved command.                        |
| F-08 | High     | The preview browser accepted unusual spellings of local addresses and could reach its own debugging port.                                                            |
| F-09 | Critical | Any customer who knew a job id could stop another company's document conversion.                                                                                     |
| F-10 | High     | Admins could cancel, retry, and see the names of colleagues' private documents.                                                                                      |
| F-11 | Medium   | Word, Excel, and PowerPoint files with many unclosed tags could tie up the server. The first fix damaged some text; see R-1.                                         |
| F-12 | Medium   | A document could disguise the marker that ends quoted notes.                                                                                                         |

### Found in review

Daniel found R-1 to R-5 in commit `951fb4417`. R-6 and R-7 were found while fixing them.

| ID  | Severity | Problem and fix                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-1 | High     | The F-11 fix damaged Office text containing "İ", because its lower-case form is longer and every later cut moved. Only A to Z are lower-cased now. Test: `packages/clawql-memory/src/vault/office-extract.test.ts`.                                                                                                                                             |
| R-2 | High     | An admin could register their own phone for a colleague and receive that person's approval alerts, and could read raw push tokens. Nobody can register for someone else now, and no response carries a token or any part of one. The mobile app no longer shows it.                                                                                             |
| R-3 | High     | MCP sessions were tied only to the company. They now belong to the company plus the user or API key, for sending, reading, and closing. Hosted mode refuses a session with no recorded owner. Test: `src/http/t36-mcp-session-isolation.test.ts`.                                                                                                               |
| R-4 | Medium   | `/api/runtime/dashboard` gave server folder paths to anyone, and `/api/k8s/health` ran `kubectl` for anyone. Both answer 404 in hosted mode before doing any work. Probes and deploy checks now use `/api/healthz`, which only says that the process is up. The inventory test found no other open route.                                                       |
| R-5 | Medium   | The guest link limit stored visitors' IP addresses as readable text. So did every limit outside sign-in. All console limiter keys are now keyed hashes, with no per-route setting to forget. Test: `apps/dashboard/src/lib/managed/rate-limit.test.ts`.                                                                                                         |
| R-6 | Medium   | The gateway's webhook limit also stored readable IP addresses in Postgres. It now uses the same keyed hash. The gateway did not have `CLAWQL_RATE_LIMIT_HMAC_SECRET`, so the chart now provides it and a hosted gateway refuses to start without it. Test: `src/http/webhooks/webhook-rate-limit.test.ts`, and the stored rows in the two-server Postgres test. |
| R-7 | Low      | Sign-up and OAuth limits kept readable IP addresses, and sign-up also kept emails, in memory only. They are now hashed with a key that exists only in that process.                                                                                                                                                                                             |

## Known gaps, not fixed

- **One of the two OAuth limits can be avoided.** The inner limit on the gateway's OAuth routes trusts the first address in `X-Forwarded-For`, which the caller controls. The outer limit still counts by connecting address, which behind a proxy is the proxy's. It is older than this review. Severity: Low.
- **Three gateway limits still hold readable IP addresses in memory.** Metrics, GraphQL, and the outer OAuth limit use the library's own store, which drops them within two minutes. They are never written to disk or a database.
- **`/api/status` is public and unlimited.** Each call makes up to three short network checks. It returns only up or down.
- **Search snippets can be slightly off** in notes with "İ". The stored text is correct.

## Waiting on T38a images

Repeat these on the signed Intel and ARM images before T38b:

1. Run areas 1, 2, 4, 5, 6, 7, and 8 against running containers with two companies and two replicas on Postgres.
2. Attack areas 3, 9, and 10, which have had no new attack.
3. Scan every image for known problems and secrets, and scan the full git history for secrets.
4. Check security headers, cookie flags, and framing on the deployed address.
5. Check that containers run without root and start no unexpected processes.
6. Attack the Docling container with hostile scans.
7. Run the dependency check again on the day the images are built.

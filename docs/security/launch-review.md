# Launch attack review (T36)

**Status: not finished.** This is an internal review by the team that builds the product. It is not a third-party audit.

**Date:** December 27, 2026 (America/Los_Angeles). **Pull request:** [#1975](https://github.com/danielsmithdevelopment/ClawQL/pull/1975). **Second pass:** December 27 and 28, 2026, on the branch `cursor/t36-remaining-attacks-0e26`.

## How it was done, and what that leaves out

T36 asks for several fresh reviewers, one area each, attacking a running production build with two companies. That is not what happened:

- One agent session did the review and wrote the fixes. Daniel then reviewed the result and found five more problems, listed under [Found in review](#found-in-review).
- Attacks ran against route handlers, stores, the preview proxy, and an HTTP gateway started inside tests. **Nothing here ran against the T38a release candidate images**, which do not exist yet.
- The first pass attacked six areas. The second pass was done by a different agent session, which had written none of the code, with helpers for areas 3 and 9. It attacked areas 3, 9, and 10, and what the first pass had left open in areas 1, 2, and 8. Each area below says what is still open.
- The second pass also ran against route handlers, stores, and gateways started inside tests. Only the script injection test used a production build of the console in a real browser, with a fake sign-in service and a fake Vault. Stripe was always a fake. **No test used Postgres with two servers, a deployed address, or a real payment.**

## What was tried, by area

"Attacked" means someone tried to break it in this review. "Existing tests only" means no new attack was tried.

### 1. Between customers: attacked

- Every dashboard `route.ts` is found from the source and called as a hosted production console, with no credential and with a present but invalid one. Any route that does not refuse must be on a short list with a reason (`apps/dashboard/src/route-sign-in-inventory.test.ts`).
- Company B sent company A's ids in the body, query, and headers to keys, connections, chat, and memory, and tried to climb out of its own folder. Refused.
- Company B used company A's MCP session to send, read the stream, and close it. Found and fixed (F-02).
- Shared desktop chat routes were reachable by any signed-in customer. Found and fixed (F-01).

- **Second pass:** company B sent company A's real ids to every dashboard route, plainly and with A's company id in the query, header, and body. Each time, B had to be refused, see none of A's text, and change nothing A stores. Company A then sent the same request and had to succeed, so a refusal cannot come from a broken setup. A new route or a new Agent Chat action without a case fails the test (`apps/dashboard/src/t36-other-company-ids.test.ts`). No dashboard route let B in.
- **Second pass:** the gateway's `/credits` pages and `/audit` tool. Found and fixed (S-01, S-03).

**Not tested:** ids sent to every gateway tool, and two servers sharing one Postgres.

### 2. Between people in one company: attacked

- A member and an admin each tried to register a push device for the other, list push tokens, and remove the other's devices. Found and fixed (F-03, R-2).
- A member used a colleague's MCP session, and a second API key used the first key's session. Found and fixed (R-3).
- An admin tried to cancel, retry, and open a colleague's private documents, and to view a colleague's preview browser. Found and fixed for document jobs (F-10); the others were already refused.
- Guest links: replay after revoking, use after the thread becomes local-only, write attempts, and guessing. Found and fixed (F-05, F-06).

- **Second pass:** an ordinary member and a former admin called every admin route in the inventory, and an admin then succeeded on the same request. People tried to approve, decline, and mark as applied their own and each other's requests. A removed person tried their old API keys, computer, and sign-in. Found and fixed (S-02, S-10, S-11, S-12, S-23). Test: `apps/dashboard/src/t36-people-and-roles.test.ts`.

**Waiting for another pull request:** an admin who is made an ordinary member keeps admin access until [#1984](https://github.com/danielsmithdevelopment/ClawQL/pull/1984) merges. The test lists the routes this affects, and passes only with that exact list or with none. A trial merge with #1984 passed with none.

### 3. Stored credentials: attacked in the second pass

- One company tried to get another company's stored tokens and cloud keys from the gateway: by asking as itself, with no company, with a company id that climbs folders or differs only in letter case, after the other company's secret was cached, and by moving the encrypted file into its own folder. Refused. The other ways to name a connection, key, or MCP server were traced in the code. No problem was found. Tests: `src/provider-vault/t36-other-company-secrets.test.ts` and `apps/dashboard/src/lib/managed/live/t36-other-company-secrets.test.ts`.
- A stored secret sent to an address that the caller controls, by a redirect or a changed address. Covered in area 9.

**Not tested:** chat model keys, the sign-in return step for connections, and gRPC sources were read but not attacked. The model server with two companies, and Postgres with two servers, were not run.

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
- **Second pass:** the gateway's OAuth limit. Found and fixed (S-26). A removed person's sign-in stops at their next request.
- Existing tests passed for reused, expired, and wrong sign-in links, password reset, invitations, and forged roles.

**Not tested:** stolen cookies, and passkey tricks against a running server.

### 8. Web: attacked in part

- `javascript:`, `data:`, and `vbscript:` links and false source numbers in model answers. Refused.
- Existing tests passed for cross-site requests and open redirects.

- **Second pass:** script was saved in a person's name, the company name, a file name, a note, a connected account, an API key, a computer, a thread title, a model answer, a pull request, and a waiting change. An admin then opened 22 console addresses in Chrome, including a few pages that hosted mode does not offer. No script ran, and no page contained an element made from the text. The same text was first shown to run when written into the page as HTML, so the test can fail. Test: `apps/dashboard/src/t36-script-injection.wire.test.ts`. It needs a production build, so CI skips it.
- **Second pass:** links to the sign-in page. Found and fixed (S-13, S-24). Tests: `session.wire.test.ts` and `callback.wire.test.ts` in `apps/dashboard/src/app`, and `apps/dashboard/src/lib/managed/sign-in-link-error.test.ts`.

**Not tested:** the HTML pages that the gateway makes itself were read, not opened. Loading the console in a frame, and security headers and cookie flags on a deployed address, were not tried.

### 9. Requests from our server: attacked in the second pass

- Every place found that takes a web address from a customer was listed and attacked with private and cloud metadata addresses, unusual spellings, redirects to private addresses, and DNS answers that change between the check and the request: custom sources, MCP and WebMCP sources, connection sign-in, web fetch, form submit, scheduled checks, webhooks, paid requests (x402), the secrets manager, and the company's own model address. Found and fixed (S-04, S-05, S-14 to S-18, S-22). The checks now use one shared function that connects only to the address it checked.
- Tests: `src/t36-server-requests.test.ts`, `src/http/t36-sources-propose-gateway.test.ts`, and `apps/dashboard/src/lib/managed/live/t36-hosted-addresses.test.ts`.

**Not tested:** gRPC sources, DuckDB, and the address that Docling accepts.

### 10. Money: attacked in the second pass, with a fake Stripe

- False, changed, old, and unsigned events; the same event again, ten times at once, and under new ids; events out of order; test events on a live server. Found and fixed (S-07, S-08, S-19, S-20).
- A cheaper price, more seats, a free trial, a coupon, or another plan sent by the browser. Ignored. Naming another company was not; found and fixed (S-21).
- Twenty requests at once against documents, storage, seats, invitations, credits, model calls, and x402 payments. Seats, invitations, and credits held. Found and fixed for the others (S-06, S-09, S-25).
- Tests: `packages/clawql-payments/src/t36-money-attacks.test.ts`, `packages/clawql-payments/src/t36-parallel-limits.test.ts`, `packages/clawql-inference/src/api/t36-model-call-limits.test.ts`, and `apps/dashboard/src/lib/managed/live/t36-upload-limits.test.ts`.

**Not tested:** Stripe test mode, and the Cloudflare webhook, which [#1982](https://github.com/danielsmithdevelopment/ClawQL/pull/1982) changes. API keys, computers, and automations have no limit on how many a company can make, so there was nothing to pass.

### Other checks T36 asks for

| Check                          | Result                                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependencies with known issues | `npm audit --omit=dev` found 0 on December 27, 2026, for the root and `apps/dashboard`. Other packages were not checked.                                                                                                |
| Secrets in git history         | Done on December 27, 2026: 8,425 commits on all branches, tags, and pull requests, with gitleaks and TruffleHog. One real key was found. It opened a throwaway development Vault, and Daniel has been told where it is. |
| Image scan                     | Not done. Waits for T38a images.                                                                                                                                                                                        |
| Security headers and cookies   | Not done on a deployed address. Waits for T38a images.                                                                                                                                                                  |
| `SECURITY.md` contact          | It lists GitHub private reports and `daniel@clawql.com`. Nobody sent a test message to confirm that either one is answered.                                                                                             |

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

### Found in the second pass

Each has a fix and a test that failed before the fix. Unless a test is named here, it is one of the files listed under its area. The severities are ours.

| ID   | Severity | Problem and fix                                                                                                                                                                                                           |
| ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-01 | Critical | A customer API key could act on another company through the gateway's `/credits` pages. Hosted gateways now answer 404, and other gateways use only the key's own company. Test: `src/http/t36-credits-pages.test.ts`.    |
| S-02 | High     | Removing a person from a company left their API keys working. All their keys and computers now stop. If the other ids they are stored under cannot be read, the removal is refused with "try again", and nothing changes. |
| S-03 | High     | The gateway's `/audit` list included the names of colleagues' private documents.                                                                                                                                          |
| S-04 | High     | Proposing an MCP server as a source could reach addresses inside our network.                                                                                                                                             |
| S-05 | High     | The hosted console called a model address that a company had registered, including private ones. It no longer calls it.                                                                                                   |
| S-06 | Medium   | With credits on, a caller who repeated a correlation id, or set the usual `user` field, paid for one model call and got the rest free. Streamed answers and tool calls took no credits at all.                            |
| S-07 | Medium   | A cancelled plan could open again when an older event arrived in the same second or at the same moment.                                                                                                                   |
| S-08 | Medium   | When Stripe could not be reached during activation, we told Stripe that all was well. It did not send the event again, so a paying company stayed read-only.                                                              |
| S-09 | Medium   | Uploads and model calls sent together could pass the plan's monthly limit.                                                                                                                                                |
| S-10 | Medium   | A person without the approver role could decline a change or mark it as applied.                                                                                                                                          |
| S-11 | Medium   | Deleting your own document could also delete a colleague's waiting upload.                                                                                                                                                |
| S-12 | Medium   | An ordinary member could not delete their own account.                                                                                                                                                                    |
| S-13 | Medium   | A link that carried a stranger's sign-in silently replaced the person who was signed in. Their next upload would have gone to the stranger's company. It is now refused until they sign out.                              |
| S-14 | Medium   | The secrets manager setting accepted private addresses on the hosted console.                                                                                                                                             |
| S-15 | Medium   | Scheduled checks could reach private addresses.                                                                                                                                                                           |
| S-16 | Medium   | Web fetch in raw mode could reach private addresses.                                                                                                                                                                      |
| S-17 | Medium   | Paid requests (x402) could reach private addresses.                                                                                                                                                                       |
| S-18 | Medium   | Looking up an OAuth client by its web address could reach private addresses.                                                                                                                                              |
| S-19 | Low      | Copies of one checkout event that arrived together each made a company.                                                                                                                                                   |
| S-20 | Low      | Test payments were accepted on a server with live Stripe keys, made-up store receipts opened a plan (only with our internal token), and yen were credited as cents.                                                       |
| S-21 | Low      | With self-serve checkout on and no sign-in configured, a visitor could name another company in the checkout.                                                                                                              |
| S-22 | Low      | Webhooks, approved custom sources, and form submit did not use the shared address check, and that check missed some special address ranges.                                                                               |
| S-23 | Low      | The console could make API keys with scopes that it does not offer.                                                                                                                                                       |
| S-24 | Low      | The sign-in page showed any sentence that a link put in its address. It now shows only our own messages.                                                                                                                  |
| S-25 | Low      | The daily limit on x402 payments started again with every new session.                                                                                                                                                    |
| S-26 | Low      | One of the two OAuth limits trusted the first address in `X-Forwarded-For`, which the caller controls. The first pass had listed it as a known gap. Test: `packages/clawql-auth/src/inbound/http.test.ts`.                |

## Known gaps, not fixed

- **Three gateway limits still hold readable IP addresses in memory.** Metrics, GraphQL, and the outer OAuth limit use the library's own store, which drops them within two minutes. They are never written to disk or a database.
- **The console's content security policy allows inline scripts.** It would not stop injected script, so the console depends on showing text as text, which is what area 8 tested.
- **A remote-controlled browser looks names up itself**, so changing DNS answers are not stopped there. It is off unless an operator turns it on.
- **Custom sources load from one file shared by the whole gateway in hosted mode.** Customers cannot write to it.
- **x402 payment limits are kept in memory**, so a restart starts the day again and two servers do not share them. Outgoing payments are off by default.
- **An unknown Stripe price keeps the plan named in the checkout.** Our server writes that name, so a customer cannot choose it.
- **`/api/status` is public and unlimited.** Each call makes up to three short network checks. It returns only up or down.
- **Search snippets can be slightly off** in notes with "İ". The stored text is correct.

## Waiting on T38a images

Repeat these on the signed Intel and ARM images before T38b:

1. Run areas 1, 2, 4, 5, 6, 7, and 8 against running containers with two companies and two replicas on Postgres.
2. Repeat the second-pass attacks in areas 3, 8, 9, and 10 there, and area 10 in Stripe test mode.
3. Scan every image for known problems and secrets, and scan any git history added since December 27, 2026.
4. Check security headers, cookie flags, and framing on the deployed address.
5. Check that containers run without root and start no unexpected processes.
6. Attack the Docling container with hostile scans.
7. Run the dependency check again on the day the images are built.

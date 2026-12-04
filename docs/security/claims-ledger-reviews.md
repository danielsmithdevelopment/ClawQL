# ClawQL claims ledger reviews

Nov 30, 2026 · @Daniel

This log collects the reviews of PRs that add evidence for the security claims ledger (`docs/security/claims-ledger.md`), newest at the bottom.

## Review: #1593, #1594, #1596 (2026-11-30)

#1593 and #1594 can merge. #1596 (C15) can't support its claim yet: the test watches for outbound connections by patching Node's network modules inside the server process, so it can't see traffic that bypasses them. Its fault proof also injects from inside that recorder. I read b8190249, d6ec3dd2 and e0ba3a6a.

**#1594 verified:** the README now says "optional hardware attestation" (linking `docs/streams/clawql-tee.md`, which exists) and "designed to send no product telemetry". "Never shown to agents" is gone from the data-handling page. The government page now says Arweave anchors release artifacts through `clawql-release` and that program-outcome roots are planned. One small leftover: "immutable baselines" on the same page. Make it "write-once" if the baselines live in the WORM trail.

**#1596 findings**

| #   | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                                                                                                                                                                                                             |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Z1  | High     | Detection is `c15-outbound-recorder.mjs`, loaded with `--import`. It patches `net.connect`, `tls.connect`, `dns.lookup` and `http(s).request` inside the server process, and misses: child processes, worker threads (each has its own module instances), UDP (`dgram`), `new net.Socket().connect`, `dns.Resolver`, and Bun, which is what the production image runs. The network namespace silently blocks all of that, so the test stays green. | Detect at the packet layer. Inside the namespace, add a dummy interface with the default route (`ip link add d0 type dummy`, `ip route add default dev d0`), point `resolv.conf` at an address on it, and capture on `d0` with `tcpdump`. Any SYN or UDP packet leaving is a finding, whatever runtime or process sent it. Keep the patch only to say which code made the call. |
| Z2  | High     | The fault proof's injected request is made by the recorder module itself. So it proves the recorder logs its own call, not that a call from server code would be caught.                                                                                                                                                                                                                                                                           | Inject from the places that can escape: a server module behind a test-only env hook, a worker thread, a spawned `curl`, and a UDP send. With Z1 in place, each must turn the check red.                                                                                                                                                                                         |
| Z3  | Medium   | The session covers boot, `initialize` and `tools/list`, then waits 1.2 seconds. Telemetry-like behavior usually runs on a timer (update checks, heartbeats, schedulers) or behind other tools.                                                                                                                                                                                                                                                     | Stay idle for longer than any interval the server configures (at least 90 seconds), and exercise `search`, `execute` against the sink, vault and onboarding, and WORM append. Add a second run of the Docker image, which runs on Bun, in the same namespace.                                                                                                                   |
| Z4  | Low      | The sink's positive control is hit by the test session, not the server, so it only shows the sink works.                                                                                                                                                                                                                                                                                                                                           | Add a server-originated positive: configure `execute` against a sink spec, and assert the sink and the packet capture both see the server's request.                                                                                                                                                                                                                            |

**Order:** merge #1593 and #1594. Hold #1596 until Z1 and Z2 are fixed, and keep C15 at "Documented only" in the ledger until then. The same packet-layer detection should then serve C17 and the red-team suite.

### Remediation on #1596 (2026-12-01)

| #   | Status | Notes                                                                                                                                                                                                     |
| --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Z1  | Fixed  | Packet gate is `tcpdump` on TUN `c15tun` (dummy type unavailable on runners). Default route + `resolv.conf` → `10.255.255.254` so DNS/SYN/UDP leave via the TUN. Node module patch is no longer the gate. |
| Z2  | Fixed  | Four vectors via harness preload (see AA1 — no longer in product `src/`).                                                                                                                                 |
| Z3  | Fixed  | Idle default 90s; session drives `search` / `execute` / `audit`. Bun in CI via pinned `oven-sh/setup-bun` (AA2). Production image join remains a follow-up.                                               |
| Z4  | Fixed  | Server `execute` against sink spec (`CLAWQL_CAPABILITY_LIFECYCLE=0`); assert `serverSinkHits > 0`.                                                                                                        |

#1593 and #1594 merged to `main` before this remediation.

## Re-review: #1596 at da06c08f (2026-11-30)

The packet-layer redesign is right, and Z1, Z2 and Z4 hold. Three things should change before merge. The fault injector now ships inside the product. The Bun row can still pass by skipping. And the clean run has no proof the capture was working during that run.

**Verified**

- **Z1:** a TUN device carries the default route and resolver `10.255.255.254`, and `tcpdump` captures on it. Every IP packet on the TUN counts as leaving, including DNS, so a lookup alone shows up.
- **Z2:** four vectors (server fetch, worker thread, a spawned `curl`, UDP) each turn the check red.
- **Z3:** the session idles 90 seconds after calling `search`, `execute` and the audit tools.
- **Z4:** `execute` against the sink spec gives `serverSinkHits > 0`.
- **CI:** `CLAWQL_WIRE_REQUIRED=1` fails when `ip`, `tcpdump` or `/dev/net/tun` is missing.

**Findings**

| #   | Severity | Finding                                                                                                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                                                                                                                                            |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AA1 | Medium   | `src/composition/c15-fault-inject.ts` ships in the product. `mcp-http-server.ts` imports it on every boot, and it's gated only by `NODE_ENV=test`, which some deployments do set. When enabled, it fetches a URL taken from the environment, spawns `curl` on it and sends UDP. That's an exfiltration hook in the shipped server. | With packet capture, the injection point no longer has to be inside product code: any process in the namespace proves the detector. Move the four vectors into a preload under `scripts/security/`, loaded with `NODE_OPTIONS=--import` (and `--preload` for Bun). Remove the hook and its import from `src/`. |
| AA2 | Medium   | The Bun row returns `ok` with `bun-not-installed-skip` even when `CLAWQL_WIRE_REQUIRED=1`. CI installs Bun with `curl https://bun.sh/install \| bash`, which is unpinned. And Bun on the PATH still isn't the production image Z3 asked for.                                                                                       | Fail the Bun row when required. Install with `oven-sh/setup-bun`, pinned by SHA with a fixed `bun-version`. Add the image run as a follow-up: the PR image's container joining the test namespace.                                                                                                             |
| AA3 | Low      | The clean run has no packet-layer positive control of its own. If `tcpdump` captured nothing for an unrelated reason, zero leaving packets reads as a pass. The fault proofs only show capture worked in their own runs.                                                                                                           | At the start of every run, have the harness send one canary UDP packet to `10.255.255.253`. Require exactly that packet, then count everything else as the server's.                                                                                                                                           |
| AA4 | Low      | The comment in `analyzePcap` says DNS to `10.255.255.x` is excluded. The code counts every IP line, which is correct.                                                                                                                                                                                                              | Fix the comment so nobody "fixes" the code to match it.                                                                                                                                                                                                                                                        |

**Order:** fix AA1–AA3, then merge #1596 and mark C15 as tested on the wire. C17 should reuse the netns, TUN and canary setup from the start.

### Remediation AA1–AA4 on #1596 (2026-12-01)

| #   | Status | Notes                                                                                                                                                                         |
| --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AA1 | Fixed  | Fault vectors live in `scripts/security/c15-fault-preload.mjs`; product `src/composition/c15-fault-inject.ts` and its `mcp-http-server` import removed.                       |
| AA2 | Fixed  | Bun row throws when `CLAWQL_WIRE_REQUIRED=1` and bun is missing. CI uses `oven-sh/setup-bun@735343b…` with `bun-version: "1.4.5"`. Production image join is a follow-up.      |
| AA3 | Fixed  | Harness sends canary UDP to `10.255.255.253:45915` at the start of every run; clean/fault assertions require `canarySeen` and count only non-canary packets as server egress. |
| AA4 | Fixed  | `analyzePcap` comment now states every IP line on the TUN is egress (including DNS).                                                                                          |

## Re-review: #1596 at 775711f5 / d5af931b (2026-12-01)

AA1–AA4 all hold on `775711f5` (and the Prettier tip `d5af931b`). #1596 can merge once CI is green.

**Verified**

- **AA1:** nothing in `src/` refers to the fault hook; vectors load from the preload script.
- **AA2:** Bun fails when required but missing; CI installs via `setup-bun` pinned by SHA at `1.4.5`.
- **AA3:** canary goes out before the server starts; a run passes only when the canary is seen and nothing else leaves.
- **AA4:** the comment matches the code.

**Follow-up before merge:** send a second canary at the end of the 90-second idle so a capture that dies partway through also fails. After merge, keep C15 at "Tested on the wire" and state its limit: Node and Bun running the repo build; the production image is still to come.

### Remediation: end-of-idle canary + CI userns (2026-12-01)

| Item              | Status | Notes                                                                                                                              |
| ----------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| End canary        | Fixed  | Second UDP canary after idle; assertions require `canaryCount >= 2`.                                                               |
| ShellCheck SC2016 | Fixed  | Inner namespace setup moved to `c15-netns-inner.sh` so enter no longer uses a single-quoted `bash -c`.                             |
| GHA userns        | Fixed  | Best-effort AppArmor relax; `c15-netns-enter.sh` falls back to `sudo unshare --mount --net` when unprivileged `uid_map` is denied. |
| Ledger limit      | Fixed  | C15 Limits: covers Node and Bun on the repo build; production image join remains a follow-up.                                      |

## C17 secret-echo wire (follow-on to #1596)

C17 reuses `c15-netns-enter.sh` (TUN + start/end canaries). Product path: always-on value scrub in `clawql-api` (`secret-value-scrub`) + MCP wrap/audit; vault `providers.json` → gateway inject → echo sink. Fault proof: `c17-fault-preload.mjs` (`disable-secret-scrub`). Ledger C17 → **Tested on the wire** with repo-build HTTP MCP host limit (production image still to come).

## C18/C19 taint-policy wire (follow-on to #1598)

Shared suite `taint-policy-wire.e2e.test.ts` (no netns). C18: hostile plant under `untrusted-web` → session labels → `memory_ingest` blocked. C19: mutating `execute` parks under risk enforce; MCP resume approve decline-only. Fault: `c18-fault-preload.mjs` (`disable-session-ifc`). IFC deny JSON now includes `sessionLabels` / `destLabels`.

## Review: #1599 (2026-12-01)

With C15, C17, C18 and C19 on the wire, that series is done apart from C16 (TEE).

**C18** may stay **Tested on the wire**.

**C19** must stay **Partly assessed** until **CC1** lands. The hole is in the write gate in front of the taint policy that #1599 tests: `gateNativeToolBeforeInvoke` says write natives park when risk enforce is on, but only `kind: "destructive"` calls `parkMandateExecute`; `kind: "write"` falls through to `allow()` after the IFC check. Untainted (or same-family) write tools can therefore mutate without a mandate, which the taint-policy suite does not turn red for.

| #   | Severity | Finding                                                                                                                                     | Fix                                                                                                    |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| CC1 | High     | Native `kind: "write"` skips mandate park after IFC; comment and risk-enforce entry condition imply write parks, but only destructive does. | Park (or otherwise refuse silent rule rewrites) for write natives under risk enforce; extend C19 wire. |

**Order:** keep C19 partly assessed in the ledger; land CC1; then raise C19 to tested on the wire.

## Review: #1607 (IFC squatting, C1 + C2) and #1608 (erase scrub, C6)

These come from the optimization review of 3 December. The `clawql-*` half of C1 and all of C2 are fixed. The `public` half of C1 is only closed for new custom sources, and the erase scrub can be undone by a race. Fix DD1 and DD3 before merge.

**Verified**

- **First-party membership** now comes from the native-tool registry, so an existing custom source named `clawql-*` no longer joins the family.
- **New source ids** can't use `public`, `clawql`, `clawql-*` or `source*`.
- **Lean** gains the family rule and proves `non_family_blocked_into_family`. The differential pool now includes `source:clawql-*` labels.
- **Erase** redacts `log.md` bullets to a `pathId` marker and rebuilds `index.md`. Both run inside the erase's vault write lock, and the test checks that title and path are gone from `index.md`.

**Findings**

| ID  | Severity                    | Finding                                                                                                                                                                                                                                                                                                                                                                                                                        | Fix                                                                                                                                                                                    |
| --- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DD1 | High                        | A source's own name can still make it a public sink. `destLabelsForOperation` is unchanged, so any operation whose `specLabel` is `public` remains fail-open. The reserved-id check only runs when a new custom source is created. Entries already in `sources.json` aren't re-validated on load (`isCustomSourceEntry` checks types only). MCP, GraphQL and gRPC loaders use `entry.id` or `cfg.name` with no reserved check. | Treat a sink as public only when it is native or listed in `publicDestinations`, never because of its own name. Re-validate ids on load and quarantine reserved ones, in every loader. |
| DD2 | Low                         | `clawql-unknown` is in the family, so an unclassified native tool joins it by default.                                                                                                                                                                                                                                                                                                                                         | Drop it from the family, since the native-tool enumeration check already flags unclassified tools.                                                                                     |
| DD3 | High: erasure can be undone | `memory_ingest` appends to `log.md` outside the vault write lock (`memory-ingest-effect.ts:53`, after `ingest.ts` releases it). An ingest that reads `log.md` before an erase and writes after it restores the redacted line. Concurrent ingests can also lose each other's log lines.                                                                                                                                         | Append under `withVaultWriteLock`. The lock isn't reentrant, so take it in the append rather than nesting. Add a concurrent erase-plus-ingest test.                                    |
| DD4 | Medium                      | The scrub is skipped when `CLAWQL_MEMORY_OKF_LOG=0`, and the index rebuild when `CLAWQL_MEMORY_INDEX_PAGE=0`. Files written before the flag was set keep the title.                                                                                                                                                                                                                                                            | Those flags gate new writes only. Erase scrubs and rebuilds whenever the files exist.                                                                                                  |
| DD5 | Medium                      | Scrub and rebuild failures are swallowed (`catch` sets false) and the erase still reports success.                                                                                                                                                                                                                                                                                                                             | Return an explicit incomplete status that callers and the WORM record can see.                                                                                                         |
| DD6 | Info                        | Old versions of `log.md` and `index.md` in git and bucket history still hold the title; crypto-shredding covers note bodies only.                                                                                                                                                                                                                                                                                              | State this in the erasure docs and claims-ledger row, like `gitHistoryHadPlaintext`.                                                                                                   |

**Order:** fix DD1 and DD3, then merge both. DD4 and DD5 are small and can ride along.

### Re-review: #1607 at 409f5ae4c / #1608 at a689fc4f6 (DD1–DD6)

**#1607:** DD1 and DD2 verified against reproduction (squatted `clawql-*` and sink named `public` blocked; native family still allowed). Operator note: a source formerly named `public` is no longer an open sink — fail-closed by design. Merge after CI.

**#1608:** DD3–DD6 verified. One further race remains.

| ID  | Severity | Finding                                                                                                                                                                                                                                                                     | Fix                                                                                                                                                                          |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DD7 | Medium   | Post-sync `index.md` rebuild (`vaultProviderIndexEffect` / `memory-vault-post-sync-effect.ts`) still runs outside the vault lock. An erase that deletes the note between list and write restores the title until the next rebuild; erase itself would still report success. | Take the vault write lock around the post-sync rebuild (safe: that path is outside any existing lock). Extend the concurrent test to erase racing a post-sync index rebuild. |

**Order:** fix DD7, then merge #1608 after #1607.

### Remediation status

| Item | Status         | Notes                                                                                                                                    |
| ---- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| DD1  | Fixed on #1607 | `destLabelsForOperation` never maps name→PUBLIC; default config drops `source:public`; loaders + `sources.json` quarantine reserved ids. |
| DD2  | Fixed on #1607 | `clawql-unknown` removed from `NATIVE_FIRST_PARTY_SPEC_LABELS`.                                                                          |
| DD3  | Fixed on #1608 | `appendOkfMemoryLog` takes vault write lock; concurrent erase+ingest test.                                                               |
| DD4  | Fixed on #1608 | Erase scrub/rebuild ignores `OKF_LOG=0` / `INDEX_PAGE=0`.                                                                                |
| DD5  | Fixed on #1608 | `incomplete` + `incompleteReasons` on erase result; WORM `incompleteCatalog`.                                                            |
| DD6  | Documented     | `memory-obsidian` erasure section + WORM `okfCatalogHistoryMayRetainTitles`.                                                             |
| DD7  | Fixed on #1608 | `vaultProviderIndexEffect` takes vault write lock; concurrent erase vs post-sync rebuild test.                                           |

# ClawQL claims ledger reviews

Nov 30, 2026 · @Daniel

This log collects the reviews of PRs that add evidence for the security claims ledger (`docs/security/claims-ledger.md`), newest at the bottom.

## Review: #1593, #1594, #1596 (2026-11-30)

#1593 and #1594 can merge. #1596 (C15) can't support its claim yet: the test watches for outbound connections by patching Node's network modules inside the server process, so it can't see traffic that bypasses them. Its fault proof also injects from inside that recorder. I read b8190249, d6ec3dd2 and e0ba3a6a.

**#1594 verified:** the README now says "optional hardware attestation" (linking `docs/streams/clawql-tee.md`, which exists) and "designed to send no product telemetry". "Never shown to agents" is gone from the data-handling page. The government page now says Arweave anchors release artifacts through `clawql-release` and that program-outcome roots are planned. One small leftover: "immutable baselines" on the same page. Make it "write-once" if the baselines live in the WORM trail.

**#1596 findings**

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| Z1 | High | Detection is `c15-outbound-recorder.mjs`, loaded with `--import`. It patches `net.connect`, `tls.connect`, `dns.lookup` and `http(s).request` inside the server process, and misses: child processes, worker threads (each has its own module instances), UDP (`dgram`), `new net.Socket().connect`, `dns.Resolver`, and Bun, which is what the production image runs. The network namespace silently blocks all of that, so the test stays green. | Detect at the packet layer. Inside the namespace, add a dummy interface with the default route (`ip link add d0 type dummy`, `ip route add default dev d0`), point `resolv.conf` at an address on it, and capture on `d0` with `tcpdump`. Any SYN or UDP packet leaving is a finding, whatever runtime or process sent it. Keep the patch only to say which code made the call. |
| Z2 | High | The fault proof's injected request is made by the recorder module itself. So it proves the recorder logs its own call, not that a call from server code would be caught. | Inject from the places that can escape: a server module behind a test-only env hook, a worker thread, a spawned `curl`, and a UDP send. With Z1 in place, each must turn the check red. |
| Z3 | Medium | The session covers boot, `initialize` and `tools/list`, then waits 1.2 seconds. Telemetry-like behavior usually runs on a timer (update checks, heartbeats, schedulers) or behind other tools. | Stay idle for longer than any interval the server configures (at least 90 seconds), and exercise `search`, `execute` against the sink, vault and onboarding, and WORM append. Add a second run of the Docker image, which runs on Bun, in the same namespace. |
| Z4 | Low | The sink's positive control is hit by the test session, not the server, so it only shows the sink works. | Add a server-originated positive: configure `execute` against a sink spec, and assert the sink and the packet capture both see the server's request. |

**Order:** merge #1593 and #1594. Hold #1596 until Z1 and Z2 are fixed, and keep C15 at "Documented only" in the ledger until then. The same packet-layer detection should then serve C17 and the red-team suite.

### Remediation on #1596 (2026-12-01)

| # | Status | Notes |
| --- | --- | --- |
| Z1 | Fixed | Packet gate is `tcpdump` on TUN `c15tun` (dummy type unavailable on runners). Default route + `resolv.conf` → `10.255.255.254` so DNS/SYN/UDP leave via the TUN. Node module patch is no longer the gate. |
| Z2 | Fixed | `src/composition/c15-fault-inject.ts` (test-only, `NODE_ENV=test`): `server-fetch`, `worker`, `curl`, `udp` each produce leaving packets. |
| Z3 | Fixed | Idle default 90s; session drives `search` / `execute` / `audit`. Bun runtime exercised when `bun` is on `PATH` (CI installs it). |
| Z4 | Fixed | Server `execute` against sink spec (`CLAWQL_CAPABILITY_LIFECYCLE=0`); assert `serverSinkHits > 0`. |

#1593 and #1594 merged to `main` before this remediation.

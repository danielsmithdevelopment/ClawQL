# Bun CBOR seal hashes covered almost no entry content

**Status:** Ready to publish once this document’s S1 gates are on `main` (encoder fix, R1/R2 #1577, S1 repair-dialect). Assign CVE on GitHub Security Advisories when disclosing.  
**Severity:** Critical for any deployment that sealed WORM on the Bun production image with the default CBOR dialect.  
**CVE:** TBD (assign when publishing on GitHub Security Advisories)  
**Fix commits:** `9c7988c0f` (`encodeCanonicalCbor`); assess/verify + goldens in #1574; repair-marker constraints + HTTP allowlist in #1577; S1 post-fix refuse / `--confirm` / operator / harness refuse in the S1 follow-up.

## Summary

The production MCP image runs on Bun (`ENTRYPOINT ["/usr/local/bin/bun", "--smol"]`). Bun’s `cbor.encodeCanonical` emitted only the CBOR **map header** (for example one byte `a7` for a seven-key map), not the map contents. ClawQL’s default WORM seal format is CBOR, so seal hashes covered almost none of an entry’s content.

## Window

| Channel                          | Affected?       | Notes                                                                                                              |
| -------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Bun host MCP image**           | **Yes**         | From at least PR #1508 (2026-11-24) through `9c7988c0f` on 2026-11-28. History before #1508 is not confirmed here. |
| **Node process-level / D1 wire** | No for this bug | D1 spawns `node dist/server-http.js`; Node’s `cbor.encodeCanonical` works.                                         |
| **npm ≤ 7.2.0**                  | Unrelated       | Earlier line; confirm image digests if you built Bun images from `main`.                                           |

## Effect

- **Integrity:** Content tampering inside an entry could go undetected by hash verify, because the hash did not depend on field values (only on map size / structure as encoded by the broken encoder).
- **Availability:** Two entries with the same number of CBOR map keys could collide on `worm_entries.hash` (`UNIQUE`), so legitimate appends failed.
- **Why CI missed it:** Unit and D1 tests run under Node. Only the kind Calico job runs the real Bun image; D5 wire rows 7/7b surfaced the UNIQUE collisions.
- **Related (Q2):** Callers could overwrite an entry’s `id` and `writtenAt` on append (including backdating). Tip+seal+insert now mint both fields inside the seal; they cannot be overridden by input.

## Fix

Hand-written `encodeCanonicalCbor` (RFC 8949 preferred floats + sorted map keys), byte-compatible with Node `cbor.encodeCanonical`. Decode still uses `cbor.decodeFirstSync` on valid bytes. Postgres and S3 backends never reseal — they store the sealed hash and `entry_json` from dual-ack.

## Operator actions

1. Upgrade to a release / image that includes `encodeCanonicalCbor` (`9c7988c0f` or later), the R1 repair-marker constraints (#1577), and S1 repair-dialect gates.
2. Assess existing trails:
   ```bash
   curl -sS -H "Authorization: ApiKey $CLAWQL_AUDIT_API_KEY" \
     "$CLAWQL_AUDIT_URL/chain/verify?mode=assess-broken-era"
   ```
   Or call `trail.verify(entries, { mode: "assess-broken-era" })`.
3. Write a repair marker **only** via the operator CLI (not HTTP, not a raw append, not from an agent harness):
   ```bash
   clawql worm repair-dialect --dry-run [--home "$CLAWQL_HOME"]
   clawql worm repair-dialect --confirm [--home "$CLAWQL_HOME"]
   ```
   - Prints each assessed mismatch with `chainIndex`, `type`, and `writtenAt`.
   - Refuses if any mismatched entry has `writtenAt` at or after the dialect fix (`2026-11-28T19:48:55.000Z` / `9c7988c0f`) — treat those as post-fix tampering, not Bun CBOR collapse.
   - Requires `--confirm` to write; records `metadata.repairedBy` from `CLAWQL_OPERATOR_ID` (or the OS username).
   - Refused when `CLAWQL_HARNESS_ID` / `CLAWQL_IN_HARNESS` is set.
   - The marker records `metadata.assessedMismatchedIndices`. Strict verify tolerates **only** those pre-marker mismatches, and each chain may have at most one marker. Earlier entries are never shown as verified.
4. Hunt for duplicate hashes / failed appends in logs: `UNIQUE constraint failed: worm_entries.hash`.

## Disclosure plan

Public advisory after operators have a patched image **and** R1/R2 + S1 are on `main`. Changelog Security note in 8.0.0 Unreleased. Transparency promise: plain-language window, effect, and fix (this document).

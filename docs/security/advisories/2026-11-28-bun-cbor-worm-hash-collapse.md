# Bun CBOR seal hashes covered almost no entry content

**Status:** Fix merged to `main` via PR #1573 (D5, 2026-11-28). Follow-up Q1 adds Bun golden CI, assess-mode verify, and this disclosure.  
**Severity:** Critical for any deployment that sealed WORM on the Bun production image with the default CBOR dialect.  
**CVE:** TBD (assign when publishing on GitHub Security Advisories)  
**Fix commits:** `9c7988c0f` (`encodeCanonicalCbor`); assess/verify + goldens in the Q1 PR.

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

## Fix

Hand-written `encodeCanonicalCbor` (RFC 8949 preferred floats + sorted map keys), byte-compatible with Node `cbor.encodeCanonical`. Decode still uses `cbor.decodeFirstSync` on valid bytes. Postgres and S3 backends never reseal — they store the sealed hash and `entry_json` from dual-ack.

## Operator actions

1. Upgrade to a release / image that includes `encodeCanonicalCbor` (`9c7988c0f` or later).
2. Assess existing trails:
   ```bash
   # HTTP (audit API key required)
   curl -sS -H "Authorization: Bearer $CLAWQL_AUDIT_API_KEY" \
     "$CLAWQL_AUDIT_URL/chain/verify?mode=assess-broken-era"
   ```
   Or call `trail.verify(entries, { mode: "assess-broken-era" })`.
3. Append a `WORM_HASH_DIALECT_REPAIRED` marker (type string) after upgrade so verify treats earlier indices as an unverified prefix and only claims the current segment. Strict verify never reports the broken-era prefix as verified.
4. Hunt for duplicate hashes / failed appends in logs: `UNIQUE constraint failed: worm_entries.hash`.

## Disclosure plan

Public advisory after operators have a patched image. Changelog Security note in 8.0.0 Unreleased. Transparency promise: plain-language window, effect, and fix (this document).

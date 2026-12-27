# Narrow HashiCorp Vault KV v2 policy for the ClawQL / Ontologiql Console (T35-5).
# Operator-applied only (do not apply automatically from agents).
# Grants exact per-org secret names with NO wildcard over other secret names.

# Per-company audit encryption keys: lazy create (cas: 0) and read for decryption.
path "secret/data/clawql/orgs/+/audit-key" {
  capabilities = ["create", "read"]
}

# Per-company audit key metadata: read to confirm 404 after destruction, delete on org erasure / restore replay.
path "secret/metadata/clawql/orgs/+/audit-key" {
  capabilities = ["read", "delete"]
}

# Per-company connection secrets: console manages per-org connection secret bundles.
path "secret/data/clawql/orgs/+/connection-secrets" {
  capabilities = ["create", "read", "update"]
}

# Per-company connection-secrets metadata: delete only on org erasure / restore replay.
path "secret/metadata/clawql/orgs/+/connection-secrets" {
  capabilities = ["delete"]
}

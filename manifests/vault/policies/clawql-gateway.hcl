# Narrow HashiCorp Vault KV v2 policy for the ClawQL / Ontologiql Gateway (T35-5).
# Operator-applied only (do not apply automatically from agents).
# Gateway may create/read per-company audit keys and create/read/update per-company
# connection secrets; NO metadata rights and NO delete rights on anything.

path "secret/data/clawql/orgs/+/audit-key" {
  capabilities = ["create", "read"]
}

path "secret/data/clawql/orgs/+/connection-secrets" {
  capabilities = ["create", "read", "update"]
}

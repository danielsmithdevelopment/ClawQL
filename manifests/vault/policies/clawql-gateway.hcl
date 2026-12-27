# Narrow HashiCorp Vault KV v2 policy for the ClawQL / Ontologiql Gateway (T35-5).
# Operator-applied only (do not apply automatically from agents).
# Gateway may ONLY create/read per-company audit keys; NO metadata rights and NO delete rights on anything.

path "secret/data/clawql/orgs/+/audit-key" {
  capabilities = ["create", "read"]
}

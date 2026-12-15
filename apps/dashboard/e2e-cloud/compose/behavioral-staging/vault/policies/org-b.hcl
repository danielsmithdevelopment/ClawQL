# Org B (Bo billing admin) — read connection secrets only.
path "secret/data/clawql/staging/orgs/org-b/connections" {
  capabilities = ["read"]
}

path "secret/metadata/clawql/staging/orgs/org-b/connections" {
  capabilities = ["read", "list"]
}

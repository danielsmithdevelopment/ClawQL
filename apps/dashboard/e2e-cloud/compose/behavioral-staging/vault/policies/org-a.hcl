# Org A (Ana billing admin / Max member) — read connection secrets only.
path "secret/data/clawql/staging/orgs/org-a/connections" {
  capabilities = ["read"]
}

path "secret/metadata/clawql/staging/orgs/org-a/connections" {
  capabilities = ["read", "list"]
}

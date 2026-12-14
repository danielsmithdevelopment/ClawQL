# Support (internal)

Operator / support runbooks that must **not** ship on customer-facing sites (`www`, `docs.clawql.com`). Keep secrets out of these pages.

| Runbook                                      | Purpose                                                                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`passkey-recovery.md`](passkey-recovery.md) | Customer lost every approval passkey — identity (≥ email), admin notify + wait, single-admin Stripe check, `$CLAWQL_HOME` WebAuthn reset, two-key rule, audit, prohibitions |

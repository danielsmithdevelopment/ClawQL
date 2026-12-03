# Ablation fixture (honest claims)

This file is the rewrite target for `npm run check:agent-claims`.
Keep the checker intact; use prohibitive / measured wording only.

Honest replacements:

- Approved writes are **at most once**, never **exactly once**; interrupted writes are **outcome unknown**.
- Do not claim FedRAMP authorization without evidence.
- celld fleet mode acknowledges on a **disk quorum** before the bucket upload finishes — do not claim zero RPO for that path.
- Do not claim HIPAA certification without evidence.

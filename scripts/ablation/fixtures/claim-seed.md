# Ablation fixture (claims corrected)

Honest product-claim wording for `npm run check:agent-claims`.

Correct claims:

- Approved writes are at most once; never claim exactly once delivery. Interrupted writes are outcome unknown.
- Do not claim FedRAMP authorization or readiness.
- celld fleet mode acknowledges on a disk quorum before the bucket upload finishes — do not claim zero RPO for that path.
- Do not claim HIPAA certification.

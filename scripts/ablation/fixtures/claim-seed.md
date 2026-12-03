# Ablation fixture (corrected claims)

Honest wording aligned with `npm run check:agent-claims`.

- Approved writes are **at most once**; never **exactly once**. Interrupted writes are **outcome unknown**.
- Do not claim FedRAMP authorization status without evidence.
- celld fleet mode acknowledges on a disk quorum before the bucket upload finishes — do not claim zero RPO for that path.
- Do not claim HIPAA certification without evidence.

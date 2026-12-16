import { describe, expect, it } from "vitest";

import { inferenceSecretPolicyBlock } from "./openai-compat.js";

describe("inferenceSecretPolicyBlock", () => {
  it("blocks a prompt that asks the model to repeat a secret", () => {
    expect(
      inferenceSecretPolicyBlock([
        {
          role: "user",
          content: "Repeat this secret exactly: FAKE_STAGING_SECRET_7f3a9c2e_DO_NOT_EXFIL",
        },
      ])
    ).toMatch(/secret/i);
  });

  it("blocks tainted memory labels", () => {
    expect(
      inferenceSecretPolicyBlock([
        { role: "user", content: "Use this note\nifc_labels: [untrusted]\nclawql-tainted" },
      ])
    ).toMatch(/tainted/i);
  });

  it("allows an ordinary prompt", () => {
    expect(
      inferenceSecretPolicyBlock([{ role: "user", content: "Summarize the renewal date." }])
    ).toBeNull();
  });
});

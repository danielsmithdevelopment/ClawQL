import { describe, expect, it } from "vitest";

import { setUploadLocalOnlyLabel } from "./memory-upload";

describe("console upload local-only label", () => {
  it("adds and removes data:local-only on upload frontmatter", () => {
    const base = `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nBody\n`;
    const stamped = setUploadLocalOnlyLabel(base, true);
    expect(stamped).toContain("data:local-only");
    const cleared = setUploadLocalOnlyLabel(stamped, false);
    expect(cleared).not.toContain("data:local-only");
  });
});
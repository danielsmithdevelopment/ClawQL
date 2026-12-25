import { describe, expect, it } from "vitest";

import { resolvePasskeyHttpBinding } from "./passkey-http-host.js";

describe("passkey HTTP binding", () => {
  it("defaults CLAWQL_PASSKEY_ORIGIN to CLAWQL_CONSOLE_ORIGIN", () => {
    expect(
      resolvePasskeyHttpBinding({
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      })
    ).toEqual({
      rpId: "cloud.ontologiql.com",
      origin: "https://cloud.ontologiql.com",
    });
  });
});

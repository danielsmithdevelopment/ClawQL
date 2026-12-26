import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { isOntologiqlRedirectsEnabled, legacyDocsHostRedirect } from "./index.js";

describe("clawql-docs-pages-proxy legacy docs.clawql.com redirect", () => {
  it("stays OFF by default and proxies docs.clawql.com upstream", async () => {
    assert.equal(isOntologiqlRedirectsEnabled(undefined), false);
    assert.equal(isOntologiqlRedirectsEnabled({}), false);
    assert.equal(
      isOntologiqlRedirectsEnabled({ CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "false" }),
      false,
    );
    assert.equal(
      legacyDocsHostRedirect(new URL("https://docs.clawql.com/getting-started/cloud?x=1"), {}),
      null,
    );

    let proxiedUrl = "";
    let forwardedHost = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (req) => {
      proxiedUrl = req.url;
      forwardedHost = req.headers.get("X-Forwarded-Host") ?? "";
      return new Response("docs ok", { status: 200 });
    };
    try {
      const res = await worker.fetch(
        new Request("https://docs.clawql.com/getting-started/cloud?x=1"),
        { CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "false" },
      );
      assert.equal(res.status, 200);
      assert.equal(proxiedUrl, "https://clawql-docs-astro.pages.dev/getting-started/cloud?x=1");
      assert.equal(forwardedHost, "docs.clawql.com");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("redirects docs.clawql.com page-by-page with 308 when enabled", async () => {
    const res = await worker.fetch(
      new Request("https://docs.clawql.com/getting-started/cloud?x=1"),
      { CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "true" },
    );
    assert.equal(res.status, 308);
    assert.equal(
      res.headers.get("location"),
      "https://docs.ontologiql.com/getting-started/cloud?x=1",
    );
  });

  it("does not redirect docs.ontologiql.com when enabled", () => {
    assert.equal(
      legacyDocsHostRedirect(new URL("https://docs.ontologiql.com/getting-started/cloud"), {
        CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "true",
      }),
      null,
    );
  });
});

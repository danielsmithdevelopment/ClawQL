import { describe, expect, it } from "vitest";

import {
  PRODUCT_CLOUD_HOST,
  PRODUCT_CLOUD_ORIGIN,
  PRODUCT_DOCS_ORIGIN,
  PRODUCT_LIVE_DOCS_ORIGIN,
  PRODUCT_LIVE_PUBLIC_ORIGIN,
  PRODUCT_NAME,
  PRODUCT_NOREPLY_EMAIL,
  PRODUCT_PUBLIC_ORIGIN,
  PRODUCT_SUPPORT_EMAIL,
} from "./product-identity.js";

describe("product identity", () => {
  it("holds the Ontologiql name and default addresses", () => {
    expect(PRODUCT_NAME).toBe("Ontologiql");
    expect(PRODUCT_PUBLIC_ORIGIN).toBe("https://ontologiql.com");
    expect(PRODUCT_CLOUD_ORIGIN).toBe("https://cloud.ontologiql.com");
    expect(PRODUCT_DOCS_ORIGIN).toBe("https://docs.ontologiql.com");
    expect(PRODUCT_CLOUD_HOST).toBe("cloud.ontologiql.com");
  });

  it("switches live docs, site, support, and noreply addresses to ontologiql.com in PR B", () => {
    expect(PRODUCT_LIVE_PUBLIC_ORIGIN).toBe("https://ontologiql.com");
    expect(PRODUCT_LIVE_DOCS_ORIGIN).toBe("https://docs.ontologiql.com");
    expect(PRODUCT_SUPPORT_EMAIL).toBe("hello@ontologiql.com");
    expect(PRODUCT_NOREPLY_EMAIL).toBe("noreply@ontologiql.com");
  });
});

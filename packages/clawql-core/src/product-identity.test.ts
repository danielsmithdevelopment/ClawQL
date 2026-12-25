import { describe, expect, it } from "vitest";

import {
  PRODUCT_CLOUD_HOST,
  PRODUCT_CLOUD_ORIGIN,
  PRODUCT_DOCS_ORIGIN,
  PRODUCT_NAME,
  PRODUCT_PUBLIC_ORIGIN,
} from "./product-identity.js";

describe("product identity", () => {
  it("holds the Ontologiql name and the three default addresses", () => {
    expect(PRODUCT_NAME).toBe("Ontologiql");
    expect(PRODUCT_PUBLIC_ORIGIN).toBe("https://ontologiql.com");
    expect(PRODUCT_CLOUD_ORIGIN).toBe("https://cloud.ontologiql.com");
    expect(PRODUCT_DOCS_ORIGIN).toBe("https://docs.ontologiql.com");
    expect(PRODUCT_CLOUD_HOST).toBe("cloud.ontologiql.com");
  });
});

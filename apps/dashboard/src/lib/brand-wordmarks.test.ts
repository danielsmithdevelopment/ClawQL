import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { BRAND_WORDMARK_DARK, BRAND_WORDMARK_LIGHT } from "./brand-wordmarks";

function pngBytes(dataUri: string): Buffer {
  const prefix = "data:image/png;base64,";
  expect(dataUri.startsWith(prefix)).toBe(true);
  return Buffer.from(dataUri.slice(prefix.length), "base64");
}

describe("brand wordmarks", () => {
  it("matches the published dark and light wordmark files", () => {
    const brand = join(import.meta.dirname, "../../public/brand");
    expect(pngBytes(BRAND_WORDMARK_DARK)).toEqual(
      readFileSync(join(brand, "clawql-wordmark-dark@2x.png")),
    );
    expect(pngBytes(BRAND_WORDMARK_LIGHT)).toEqual(
      readFileSync(join(brand, "clawql-wordmark-light@2x.png")),
    );
  });
});

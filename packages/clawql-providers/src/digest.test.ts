import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildProvidersLock,
  isDerivedGraphqlArtifact,
  isDocumentationMarkdown,
  listProviderSymlinks,
  verifyProvidersLock,
  VENDORED_SCHEMA_SDL_PATHS,
} from "./digest.js";

describe("isDerivedGraphqlArtifact", () => {
  it("keeps vendored SDL paths as source", () => {
    expect(VENDORED_SCHEMA_SDL_PATHS).toContain("linear/schema.graphql");
    expect(isDerivedGraphqlArtifact("linear/schema.graphql")).toBe(false);
  });

  it("treats Omnigraph outputs as derived", () => {
    expect(isDerivedGraphqlArtifact("github/introspection.json")).toBe(true);
    expect(isDerivedGraphqlArtifact("github/schema.graphql")).toBe(true);
    expect(isDerivedGraphqlArtifact("google/apis/compute-v1/schema.graphql")).toBe(true);
  });
});

describe("providers lock", () => {
  it("skips documentation markdown from the lock", () => {
    expect(isDocumentationMarkdown("README.md")).toBe(true);
    expect(isDocumentationMarkdown("aws/apis/README.md")).toBe(true);
    expect(isDocumentationMarkdown("demo/openapi.yaml")).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "clawql-providers-md-"));
    const providers = join(root, "providers");
    mkdirSync(join(providers, "demo"), { recursive: true });
    writeFileSync(join(providers, "demo", "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(providers, "README.md"), "# docs only\n");
    writeFileSync(join(providers, "demo", "notes.md"), "not a pin\n");

    const lock = buildProvidersLock(providers);
    expect(lock.files["demo/openapi.yaml"]).toMatch(/^[a-f0-9]{64}$/);
    expect(lock.files["README.md"]).toBeUndefined();
    expect(lock.files["demo/notes.md"]).toBeUndefined();
    expect(verifyProvidersLock(providers, lock).ok).toBe(true);
  });

  it("round-trips and catches mutation", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-providers-"));
    const providers = join(root, "providers");
    mkdirSync(join(providers, "demo"), { recursive: true });
    writeFileSync(join(providers, "demo", "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(providers, "demo", "introspection.json"), '{"derived":true}');

    const lock = buildProvidersLock(providers);
    expect(lock.files["demo/openapi.yaml"]).toMatch(/^[a-f0-9]{64}$/);
    expect(lock.files["demo/introspection.json"]).toBeUndefined();
    expect(verifyProvidersLock(providers, lock).ok).toBe(true);

    writeFileSync(join(providers, "demo", "openapi.yaml"), "openapi: 3.1.0\n");
    const bad = verifyProvidersLock(providers, lock);
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.kind === "mismatch")).toBe(true);
  });

  it("reports symlinks as verify issues (not hashed into the lock)", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-providers-symlink-"));
    const providers = join(root, "providers");
    mkdirSync(join(providers, "demo"), { recursive: true });
    writeFileSync(join(providers, "demo", "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(root, "outside.yaml"), "secret: true\n");
    symlinkSync(join(root, "outside.yaml"), join(providers, "demo", "leak.yaml"));

    expect(listProviderSymlinks(providers)).toEqual(["demo/leak.yaml"]);
    const lock = buildProvidersLock(providers);
    expect(lock.files["demo/leak.yaml"]).toBeUndefined();
    const result = verifyProvidersLock(providers, lock);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual({ kind: "symlink", path: "demo/leak.yaml" });
  });
});

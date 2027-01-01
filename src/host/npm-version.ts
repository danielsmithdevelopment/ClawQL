/**
 * Single source for MCP `Implementation.version` — reads clawql-mcp's own `package.json` at runtime.
 *
 * Resolve from this file, not `getPackageRoot()`: that returns the package holding the provider
 * specs, which is `clawql-providers` in an npm install.
 */

import { readFileSync } from "node:fs";

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf-8")
    ) as { version?: string };
    return pkg.version?.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const NPM_PACKAGE_VERSION = readVersion();

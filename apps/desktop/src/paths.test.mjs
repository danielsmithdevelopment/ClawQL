import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BRIDGE_PORT,
  DASHBOARD_PORT,
  clawqlHome,
  desktopServiceEnv,
  desktopRootFromMain,
  repoRootFromMain,
} from "./paths.mjs";

describe("desktop paths", () => {
  it("exposes stable local ports", () => {
    assert.equal(DASHBOARD_PORT, 3040);
    assert.equal(BRIDGE_PORT, 8787);
  });

  it("defaults vault home under ~/.ClawQL", () => {
    const prev = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    try {
      assert.equal(clawqlHome(), join(homedir(), ".ClawQL"));
    } finally {
      if (prev !== undefined) process.env.CLAWQL_OBSIDIAN_VAULT_PATH = prev;
    }
  });

  it("desktopServiceEnv forces localhost desktop mode", () => {
    const prev = process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
    const prevSurface = process.env.CLAWQL_CONSOLE_SURFACE;
    delete process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
    delete process.env.CLAWQL_CONSOLE_SURFACE;
    try {
      const env = desktopServiceEnv("/tmp/clawql-home-test");
      assert.equal(env.CLAWQL_DESKTOP_MODE, "1");
      assert.equal(env.HOSTNAME, "127.0.0.1");
      assert.equal(env.PORT, "3040");
      assert.equal(env.CLAWQL_DASHBOARD_ALLOW_K8S_SYNC, "0");
      assert.match(env.CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL, /127\.0\.0\.1:8787/);
      assert.notEqual(env.CLAWQL_CONSOLE_SURFACE, "managed");
    } finally {
      if (prev !== undefined) process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE = prev;
      if (prevSurface !== undefined) process.env.CLAWQL_CONSOLE_SURFACE = prevSurface;
    }
  });

  it("desktopServiceEnv opts into managed Review fixture", () => {
    const prev = process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
    process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE = "1";
    try {
      const env = desktopServiceEnv("/tmp/clawql-home-test");
      assert.equal(env.CLAWQL_CONSOLE_SURFACE, "managed");
      assert.equal(env.CLAWQL_DESKTOP_MANAGED_FIXTURE, "1");
      // V1: fixture must not pair with NODE_ENV=production (boot refuse).
      assert.equal(env.NODE_ENV, "development");
    } finally {
      if (prev === undefined) delete process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
      else process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE = prev;
    }
  });

  it("desktopServiceEnv keeps NODE_ENV=production without managed fixture", () => {
    const prev = process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
    const prevSurface = process.env.CLAWQL_CONSOLE_SURFACE;
    delete process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
    delete process.env.CLAWQL_CONSOLE_SURFACE;
    try {
      const env = desktopServiceEnv("/tmp/clawql-home-test");
      assert.equal(env.NODE_ENV, "production");
    } finally {
      if (prev !== undefined) process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE = prev;
      if (prevSurface !== undefined) process.env.CLAWQL_CONSOLE_SURFACE = prevSurface;
    }
  });

  // D6b DT5 — per-launch mint when CLAWQL_DESKTOP_API_TOKEN is unset.
  it("desktopServiceEnv mints distinct tokens across launches (DT5)", () => {
    const prev = process.env.CLAWQL_DESKTOP_API_TOKEN;
    delete process.env.CLAWQL_DESKTOP_API_TOKEN;
    try {
      const a = desktopServiceEnv("/tmp/clawql-d6b-dt5-a");
      delete process.env.CLAWQL_DESKTOP_API_TOKEN;
      const b = desktopServiceEnv("/tmp/clawql-d6b-dt5-b");
      assert.ok(a.CLAWQL_DESKTOP_API_TOKEN);
      assert.ok(b.CLAWQL_DESKTOP_API_TOKEN);
      assert.notEqual(a.CLAWQL_DESKTOP_API_TOKEN, b.CLAWQL_DESKTOP_API_TOKEN);
    } finally {
      if (prev === undefined) delete process.env.CLAWQL_DESKTOP_API_TOKEN;
      else process.env.CLAWQL_DESKTOP_API_TOKEN = prev;
    }
  });

  it("resolves repo + desktop roots from main module URL", () => {
    const mainUrl = pathToFileURL(join(process.cwd(), "src", "main.mjs")).href;
    const desktop = desktopRootFromMain(mainUrl);
    const repo = repoRootFromMain(mainUrl);
    assert.match(desktop.replace(/\\/g, "/"), /apps\/desktop$/);
    assert.equal(join(repo, "apps", "desktop"), desktop);
  });
});

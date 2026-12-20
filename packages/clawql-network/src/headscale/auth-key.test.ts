import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { initNetworking } from "../init/clawql-network-init.js";
import { bootstrapHeadscale } from "./bootstrap.js";
import { joinMesh, joinMeshWithOneTimeAuthKey } from "./node-registration.js";
import { redactSecrets } from "../internal/subprocess.js";

const AUTH_KEY = "hskey-auth-one-time-TESTVALUE-do-not-persist-9f3a";

const collectFiles = async (root: string): Promise<string[]> => {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.push(path);
    }
  };
  await walk(root);
  return out;
};

describe("Headscale auth key handling", () => {
  it("does not persist CLAWQL_HEADSCALE_AUTHKEY or a one-time key argument", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-authkey-"));
    const previousHome = process.env.CLAWQL_HOME;
    const previousKey = process.env.CLAWQL_HEADSCALE_AUTHKEY;
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_HEADSCALE_AUTHKEY = AUTH_KEY;
    try {
      await Effect.runPromise(bootstrapHeadscale({ controlPlaneHost: "localhost" }));
      await Effect.runPromise(
        initNetworking({ home, controlPlaneHost: "localhost", nodeId: "auth-node" })
      );
      await Effect.runPromise(
        joinMesh("auth-node", { loginServerUrl: "https://headscale.example.com", home })
      );
      await Effect.runPromise(
        joinMeshWithOneTimeAuthKey("auth-node", AUTH_KEY, {
          loginServerUrl: "https://headscale.example.com",
          home,
        })
      );

      const files = await collectFiles(home);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const body = await readFile(file, "utf8");
        expect(body, file).not.toContain(AUTH_KEY);
        expect(body, file).not.toContain("CLAWQL_HEADSCALE_AUTHKEY");
      }
    } finally {
      if (previousHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = previousHome;
      if (previousKey === undefined) delete process.env.CLAWQL_HEADSCALE_AUTHKEY;
      else process.env.CLAWQL_HEADSCALE_AUTHKEY = previousKey;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("redacts auth keys from command error text", () => {
    const raw = `tailscale up --login-server https://hs.example --authkey ${AUTH_KEY}`;
    expect(redactSecrets(raw, [AUTH_KEY])).toBe(
      "tailscale up --login-server https://hs.example --authkey [redacted]"
    );
    expect(redactSecrets(raw, [AUTH_KEY])).not.toContain(AUTH_KEY);
  });
});

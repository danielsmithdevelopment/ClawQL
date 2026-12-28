import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

const script = join(import.meta.dirname, "touches-state-storage.sh");
const usesHelper = 'import { updateJsonObject } from "clawql-core";\n';
let repo;

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd: repo,
    encoding: "utf8",
  });

function write(path, text) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

/** Commit the change, then ask the script about every path in it. */
function touchesStorage(change) {
  git("checkout", "-q", "--detach", "start");
  change();
  git("add", "-A");
  git("commit", "-qm", "change", "--no-gpg-sign", "--no-verify");
  const files = git("diff", "--name-only", "start", "HEAD");
  const run = spawnSync("bash", [script, "start"], { cwd: repo, input: files, encoding: "utf8" });
  assert.ok(run.status === 0 || run.status === 1, run.stderr);
  return run.status === 0;
}

describe("touches-state-storage", () => {
  before(() => {
    repo = mkdtempSync(join(tmpdir(), "clawql-touches-state-"));
    git("init", "-q");
    write("packages/a/src/store.ts", usesHelper);
    write("packages/a/src/math.ts", "export const one = 1;\n");
    write("apps/dashboard/src/app/[id]/page.tsx", "export default () => null;\n");
    write("docs/state.md", "updateJsonObject\n");
    git("add", "-A");
    git("commit", "-qm", "start", "--no-gpg-sign", "--no-verify");
    git("tag", "start");
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it("is false for code that has nothing to do with storage, and for docs", () => {
    assert.equal(
      touchesStorage(() => write("packages/a/src/math.ts", "export const one = 2;\n")),
      false
    );
    assert.equal(
      touchesStorage(() => write("docs/state.md", "updateJsonObject again\n")),
      false
    );
  });

  it("is true for a store, a new store, and a page that starts using one", () => {
    assert.equal(
      touchesStorage(() => write("packages/a/src/store.ts", `${usesHelper}// x\n`)),
      true
    );
    assert.equal(
      touchesStorage(() => write("src/new-store.ts", usesHelper)),
      true
    );
    assert.equal(
      touchesStorage(() => write("apps/dashboard/src/app/[id]/page.tsx", usesHelper)),
      true
    );
  });

  it("is true when a store stops using the helper or is deleted", () => {
    assert.equal(
      touchesStorage(() => write("packages/a/src/store.ts", "export {};\n")),
      true
    );
    assert.equal(
      touchesStorage(() => rmSync(join(repo, "packages/a/src/store.ts"))),
      true
    );
  });

  it("is true for the Postgres test mode itself", () => {
    assert.equal(
      touchesStorage(() => write("scripts/testing/postgres-state/setup.mjs", "export {};\n")),
      true
    );
  });
});

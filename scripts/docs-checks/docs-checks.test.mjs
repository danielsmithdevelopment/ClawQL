/**
 * Each checker must fail on a bad example, not only pass on a good one.
 * Run: node --test scripts/docs-checks/docs-checks.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { findingsOf, planPage, readResults, reportOf } from "./check-commands.mjs";
import { groupShared, probe } from "./check-links.mjs";
import { decide, NOT_RUN } from "./command-rules.mjs";
import { tags, textOf } from "./html.mjs";
import { compareWithKnown, KNOWN_ISSUES_PATH, SECTIONS } from "./known-issues.mjs";
import { commandsInHtml } from "./page-commands.mjs";
import { splitStatements } from "./shell-text.mjs";
import { staticProblem } from "./static-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "docs-checks-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const NO_ISSUES = Object.fromEntries(SECTIONS.map((section) => [section, []]));
const CLAIMS_HEAD =
  "| ID | Surface | Claim | Status | Proof | Later |\n| --- | --- | --- | --- | --- | --- |\n";

let count = 0;
/** A tiny repository with both built sites. `files` replaces or adds files. */
function repoWith(files) {
  const root = join(scratch, String((count += 1)));
  const all = {
    "README.md": "Hello\n",
    "docs/guide.md": "Guide\n",
    "docs/launch/claims-list.md": CLAIMS_HEAD,
    "apps/www/src/app/page.tsx": "",
    "apps/www/functions/mcp.ts": "export async function onRequest() {}\n",
    "apps/www/out/_redirects": "/old /about/ 301\n",
    "apps/www/out/index.html": '<main><a href="/about/#team">About</a></main>',
    "apps/www/out/about/index.html": '<main><h2 id="team">Team</h2></main>',
    "apps/docs-astro/scripts/sync-docs-sources.mjs": "",
    "apps/docs-astro/src/content/docs/index.mdx": "",
    "apps/docs-astro/dist/index.html": "<main>Docs</main>",
    [KNOWN_ISSUES_PATH]: JSON.stringify(NO_ISSUES),
    ...files,
  };
  for (const [path, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "--all", "--force"], { cwd: root });
  return root;
}

function run(script, root, ...args) {
  const result = spawnSync("node", [join(here, script), "--root", root, ...args], {
    encoding: "utf8",
  });
  return { code: result.status, output: result.stdout + result.stderr };
}

const home = (body) => ({ "apps/www/out/index.html": `<main>${body}</main>` });

describe("HTML reader", () => {
  const html = `<!-- <a href="/c">c</a> --><script>"<a href='/s'>"</script><STYLE>a>b{}</STYLE>
    <a title="1 > 0" data-x href='/one?a=1&amp;b=2'>1 &lt; 2</a><a href=/two>two</a>`;

  it("reads tags and leaves out comments, scripts and styles", () => {
    const links = [...tags(html)].filter(({ name }) => name === "a").map(({ attrs }) => attrs.href);
    assert.deepEqual(links, ["/one?a=1&b=2", "/two"]);
    assert.equal(textOf(html).trim(), "1 < 2two");
  });

  it("stays fast on input that never closes a tag", () => {
    const started = Date.now();
    textOf(`<a\t!=${"!/\t!=".repeat(50_000)}`);
    textOf("<!--".repeat(50_000));
    assert.ok(Date.now() - started < 2000);
  });
});

describe("link checker", () => {
  it("passes on working links, redirects, function routes and repository files", () => {
    const result = run(
      "check-links.mjs",
      repoWith(
        home(`<a href="/about/#team">a</a> <a href="/old">b</a> <a href="/mcp">c</a>
          <a href="https://docs.clawql.com/">d</a> <a href="mailto:a@b.co">e</a>
          <a href="https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/guide.md">f</a>
          <!-- <a href="/commented-out">g</a> -->`)
      )
    );
    assert.equal(result.code, 0, result.output);
  });

  for (const [name, link] of [
    ["a missing page", "/gone"],
    ["a missing section", "/about/#gone"],
    ["a missing page on the other site", "https://docs.clawql.com/gone"],
    [
      "a missing repository file",
      "https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/gone.md",
    ],
  ]) {
    it(`fails on ${name}`, () => {
      const result = run("check-links.mjs", repoWith(home(`<a href="${link}">x</a>`)));
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /NEW {2}website:\/\n/);
    });
  }

  it("fails on a missing image", () => {
    const result = run("check-links.mjs", repoWith(home('<img src="/gone.png">')));
    assert.equal(result.code, 1, result.output);
  });

  it("gives the same answer when a page uses the new product address", () => {
    const issues = {
      ...NO_ISSUES,
      links: [
        { pages: ["website:/"], items: ["https://docs.clawql.com/gone"], problem: "p", fix: "f" },
      ],
    };
    const result = run(
      "check-links.mjs",
      repoWith({
        ...home('<a href="https://docs.ontologiql.com/gone">x</a>'),
        [KNOWN_ISSUES_PATH]: JSON.stringify(issues),
      })
    );
    assert.equal(result.code, 0, result.output);
  });

  it("does not contact an outside site during the internal check", () => {
    const result = run("check-links.mjs", repoWith(home('<a href="https://gone.invalid/">x</a>')));
    assert.equal(result.code, 0, result.output);
  });

  it("reports a broken menu link once", () => {
    const problems = Array.from({ length: 12 }, (_, i) => ({
      page: `docs:/p${i}/`,
      subject: "/gone",
      problem: "p",
    }));
    assert.equal(groupShared(problems, { docs: 12 }).length, 1);
    assert.equal(groupShared(problems, { docs: 100 }).length, 12);
  });

  it("never counts an unclear answer from an outside site as working", async () => {
    const answer = (status) => async () => ({ ok: status < 400, status, body: null });
    const noWait = async () => {};
    assert.equal((await probe("https://a", answer(200), noWait)).state, "ok");
    assert.equal((await probe("https://a", answer(404), noWait)).state, "broken");
    assert.equal((await probe("https://a", answer(403), noWait)).state, "unconfirmed");
    assert.equal((await probe("https://a", answer(503), noWait)).state, "unconfirmed");
  });
});

describe("known issues", () => {
  const recorded = [{ pages: ["docs:/a/"], items: ["x"], problem: "p", fix: "f" }];
  const found = { page: "docs:/a/", subject: "x", problem: "p" };

  it("accepts a recorded problem", () => {
    assert.deepEqual(compareWithKnown([found], recorded), { errors: [], stillKnown: 1 });
  });
  it("fails on a new problem", () => {
    const { errors } = compareWithKnown([found, { ...found, page: "docs:/b/" }], recorded);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^NEW {2}docs:\/b\//);
  });
  it("fails when a recorded problem is fixed but still listed", () => {
    assert.match(compareWithKnown([], recorded).errors[0], /^FIXED but still listed/);
  });
  it("fails on an entry with no suggested fix", () => {
    assert.match(compareWithKnown([found], [{ ...recorded[0], fix: "" }]).errors[0], /needs "fix"/);
  });
});

describe("command tester", () => {
  const page = "docs:/quickstart/";
  const plan = (blocks) => planPage({ page, blocks }, join(here, "../.."));

  /** Runs steps with the same session script that the container uses. */
  function runSession(steps) {
    const result = spawnSync("bash", [join(here, "sandbox-session.sh")], {
      input: JSON.stringify(steps),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: scratch },
    });
    return readResults(steps, result.stdout, result.stderr);
  }
  const step = (text, mode = "run") => ({ page, text, subject: text, mode });

  it("copies commands from code blocks and joins continued lines", () => {
    const { blocks, inline } = commandsInHtml(
      `<pre data-language="bash"><code><span>npx a \\\n  --b</span> # note\necho &quot;1\n2&quot;</code></pre>
       <pre data-language="json"><code>{}</code></pre>
       <pre><code>helm version</code></pre><pre><code>Agent → tool</code></pre>
       <code>npx clawql-mcp</code>`
    );
    assert.deepEqual(blocks.map(splitStatements), [["npx a --b", 'echo "1\n2"'], ["helm version"]]);
    assert.deepEqual(inline, ["npx clawql-mcp"]);
  });

  it("fails on a command that no rule covers", () => {
    const findings = findingsOf(plan([["some-new-tool --go"]]));
    assert.equal(findings.length, 1);
    assert.match(findings[0].problem, /no rule decides/);
  });

  it("fails when a command fails, and keeps settings for later commands", () => {
    const steps = runSession([
      step("export GREETING=hello", "setup"),
      step('test "$GREETING" = hello'),
      step("node -e 'process.exit(3)'"),
    ]);
    assert.deepEqual(
      steps.map((s) => s.problem),
      [null, null, "it ended with exit code 3"]
    );
    assert.equal(findingsOf(steps).length, 1);
  });

  it("does not trust exit code 0 from an unfinished prompt, a usage message or an HTTP error", () => {
    const done = (output) => `@@STEP ${JSON.stringify({ i: 0, code: 0, output })}`;
    const result = (extra, output) =>
      readResults([{ ...step("x"), ...extra }], done(output))[0].problem;
    assert.equal(result({}, "all good"), null);
    assert.match(result({ expect: /complete/ }, "Token: "), /stopped before it finished/);
    assert.match(result({}, "Usage: x <y>"), /usage/);
    assert.match(result({}, "@@HTTP 404\n"), /HTTP 404/);
    assert.match(result({}, "@@HTTP 000\n"), /did not answer/);
  });

  it("fails a command that was never reached or never finished", () => {
    const [first, second] = readResults([step("a"), step("b")], '@@STEP {"i":0,"started":true}');
    assert.match(first.problem, /did not finish/);
    assert.match(second.problem, /not reached/);
  });

  it("never runs destructive, production or account commands, and gives a reason", () => {
    for (const [text, rule] of [
      ["helm uninstall clawql -n clawql", "destructive"],
      ["kubectl delete namespace clawql", "destructive"],
      ['psql -c "DROP DATABASE clawql;"', "destructive"],
      ['curl -X POST "https://cloud.clawql.com/mcp"', "production"],
      ['curl -X POST "https://cloud.ontologiql.com/mcp"', "production"],
      ["curl -fsSL https://ontologiql.com/install | bash", "production"],
      ["clawql payments stripe customer create --email a@b.co", "account"],
      ["export OPENAI_API_KEY=sk-…", "fill-in"],
      ["ontologiql sandbox verify", "mac"],
    ]) {
      const decision = decide(page, text);
      assert.deepEqual([decision.mode, decision.rule], ["not-run", rule], text);
    }
    assert.ok(NOT_RUN.every((rule) => rule.reason.length > 10));
  });

  it("does not report a skipped command as working", () => {
    const report = reportOf(plan([["kubectl get pods"]]));
    assert.match(report, /Ran and worked: 0/);
    assert.match(report, /Not run: 1/);
    assert.match(report, /needs a Kubernetes cluster[^]*kubectl get pods/);
  });

  it("finds a missing script or file even for a command that is not run", () => {
    const root = join(here, "../..");
    assert.match(staticProblem("npm run no-such-script", { root }), /no "no-such-script" script/);
    assert.match(staticProblem("make no-such-target", { root }), /no "no-such-target" target/);
    assert.match(staticProblem("bash scripts/no-such.sh", { root }), /not in the repository/);
    assert.equal(staticProblem("npm run lint", { root }), null);
  });
});

describe("claims on public pages", () => {
  const page = (text) => home(`<p>${text}</p>`);
  const row = (claim) =>
    `${CLAIMS_HEAD}| A1 | \`apps/www/src/app/page.tsx\` | ${claim} | proven | \`x.test.ts\` | keep |\n`;

  for (const text of ["We are HIPAA compliant.", "It is 40% faster.", "Results are guaranteed."]) {
    it(`fails on an unlisted claim: ${text}`, () => {
      const result = run("check-page-claims.mjs", repoWith(page(text)));
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /no claims-list row/);
    });
  }

  it("passes when the claims list names it for that page", () => {
    const result = run(
      "check-page-claims.mjs",
      repoWith({ ...page("It is 40% faster."), "docs/launch/claims-list.md": row("40% faster") })
    );
    assert.equal(result.code, 0, result.output);
  });

  it("does not accept a row for another page", () => {
    const list = row("40% faster").replace("app/page.tsx", "app/pricing/page.tsx");
    const result = run(
      "check-page-claims.mjs",
      repoWith({ ...page("It is 40% faster."), "docs/launch/claims-list.md": list })
    );
    assert.equal(result.code, 1, result.output);
  });
});

describe("other hosts contacted by the website", () => {
  const bad = {
    "a font stylesheet": '<link rel="stylesheet" href="https://fonts.example.com/css">',
    "a font named in a style": `<style>@font-face{font-family:F;src:url(https://fonts.example.com/f.woff2)}
      p{font-family:F}</style><p>Text</p>`,
    "an early connection": '<link rel="preconnect" href="https://fonts.example.com">',
    "a script": '<script src="https://fonts.example.com/a.js"></script>',
    "a picture that loads on scroll":
      '<p style="height:9000px">Tall</p><img loading="lazy" src="https://fonts.example.com/a.png">',
    "a request made by the page": '<script>fetch("https://fonts.example.com/count")</script>',
  };
  for (const [name, body] of Object.entries(bad)) {
    it(`fails on ${name}`, () => {
      const result = run("check-outside-hosts.mjs", repoWith(home(body)));
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /Not allowed: fonts\.example\.com/);
    });
  }

  it("passes on a link nobody clicked, and on a host in the list", () => {
    const body = `<a href="https://example.com/">Link</a>
      <script>fetch("https://gateway.clawql.app/status").catch(() => {})</script>`;
    const result = run("check-outside-hosts.mjs", repoWith(home(body)));
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /gateway\.clawql\.app: 1 page/);
  });
});

describe("known-issues.json", () => {
  it("has every section and no other", () => {
    const issues = JSON.parse(readFileSync(join(here, "known-issues.json"), "utf8"));
    assert.deepEqual(Object.keys(issues), SECTIONS);
  });
});

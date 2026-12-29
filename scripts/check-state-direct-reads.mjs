#!/usr/bin/env node
/**
 * Fail when code reaches a store on the Postgres allowlist with a plain
 * `node:fs` call. With CLAWQL_STATE_DATABASE_URL set those stores are database
 * rows, so a direct read sees an old file and a direct write is lost, or fails
 * on the read-only copy that `state migrate` leaves.
 *
 * The check follows store paths by name: a function or constant that builds a
 * path from a store's file name is itself a store path, and so is a variable or
 * parameter that receives one. It cannot follow a path through an object or a
 * callback, and it skips stores with one file per id. The Postgres tests cover those.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const FS_CALLS = new Set(
  [
    "access",
    "appendFile",
    "chmod",
    "copyFile",
    "cp",
    "createReadStream",
    "createWriteStream",
    "exists",
    "open",
    "readFile",
    "rename",
    "rm",
    "stat",
    "truncate",
    "unlink",
    "writeFile",
  ].flatMap((name) => [name, `${name}Sync`])
);

/**
 * Direct calls that were read and accepted. `text` is the start of the call.
 * An entry that no longer matches anything fails the check, so none goes stale.
 */
const FILE_MODE_BRANCH =
  "Runs only after shouldUsePostgresJsonState or stateDatabaseUrl said files.";
const ERASED_ORG_ON_DISK =
  "Cleans an erased company out of files: file mode, or old copies in a restored home. Postgres rows are scrubbed separately.";

export const ALLOWED = [
  {
    file: "src/composition/gateway-auth.ts",
    text: "existsSync(path)",
    reason: FILE_MODE_BRANCH,
  },
  {
    file: "src/composition/gateway-auth.ts",
    text: "existsSync(homeDefault)",
    reason: FILE_MODE_BRANCH,
  },
  {
    file: "src/onboarding/gateway-cli.ts",
    text: "existsSync(vkSrc)",
    reason: "Copies self-hosted keys into the local compose example. Not used by a hosted server.",
  },
  {
    file: "src/onboarding/gateway-cli.ts",
    text: "copyFile(vkSrc",
    reason: "Copies self-hosted keys into the local compose example. Not used by a hosted server.",
  },
  {
    file: "src/provider-vault/org-connection-secrets.ts",
    text: "existsSync(path)",
    reason: FILE_MODE_BRANCH,
  },
  {
    file: "src/provider-vault/org-connection-secrets.ts",
    text: 'readFileSync(path, "utf8")',
    reason: FILE_MODE_BRANCH,
  },
  {
    file: "src/provider-vault/org-connection-secrets.ts",
    text: "statSync(path)",
    reason:
      "Cache fingerprint. In Postgres mode the shared generation counter invalidates the cache.",
  },
  {
    file: "src/provider-vault/apply-connection-secrets.ts",
    text: "existsSync(path)",
    reason:
      "Known gap, single-company installs only: startup cannot wait for a query. Hosted returns first.",
  },
  {
    file: "src/provider-vault/apply-connection-secrets.ts",
    text: 'readFileSync(path, "utf8")',
    reason:
      "Known gap, single-company installs only: startup cannot wait for a query. Hosted returns first.",
  },
  {
    file: "packages/clawql-audit/src/org-crypto.ts",
    text: "readFile(jobsPath",
    reason:
      "Extra check in a package that may not depend on clawql-core. In Postgres mode the deletion record in clawql_erasure_tombstones, checked next, is the authority.",
  },
  {
    file: "packages/clawql-core/src/utils/backup-erasure-tombstones.ts",
    text: "stat(absPath)",
    reason: ERASED_ORG_ON_DISK,
  },
  ...[
    "orgCreditsPath",
    "identitiesPath",
    "apiKeyIdxPath",
    "automationIdxPath",
    "invitesPath",
    "usagePath",
    "claimsPath",
    "deletionJobsPath",
  ].flatMap((path) =>
    [`readFile(${path}`, `writeFile(${path}`].map((text) => ({
      file: "packages/clawql-core/src/utils/backup-erasure-tombstones.ts",
      text,
      reason: ERASED_ORG_ON_DISK,
    }))
  ),
  {
    file: "apps/dashboard/src/lib/managed/live/agent-session-journal.ts",
    text: "rm(threadPath",
    reason: "Also removes an old file copy, after the row is deleted.",
  },
];

/** Store file names and path patterns, read from the allowlist in the source. */
export function readAllowlist(source) {
  const file = ts.createSourceFile("allowlist.ts", source, ts.ScriptTarget.Latest, true);
  const files = [];
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText() === "POSTGRES_STATE_FILES" &&
      node.initializer &&
      ts.isNewExpression(node.initializer)
    ) {
      for (const element of node.initializer.arguments[0].elements) files.push(element.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (files.length === 0) throw new Error("POSTGRES_STATE_FILES not found");
  return files;
}

/** The last path segment names the store; add its folder when the name is common. */
export function storeNames(allowlist, extraNames) {
  return new Set([...allowlist.map((path) => path.split("/").at(-1)), ...extraNames]);
}

function parse(path, text) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

const functionLike = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node);

/** Name a function is called by, when it has one. */
function functionName(node) {
  if (node.name) return node.name.getText();
  const parent = node.parent;
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null;
}

/** Names a function declares itself: its parameters and variables, not those of inner functions. */
function declaredNames(node) {
  const names = new Set();
  const add = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const element of name.elements) if (element.name) add(element.name);
  };
  for (const parameter of node.parameters) add(parameter.name);
  const visit = (child) => {
    if (functionLike(child)) return;
    if (ts.isVariableDeclaration(child)) add(child.name);
    ts.forEachChild(child, visit);
  };
  if (node.body) visit(node.body);
  return names;
}

/** Tracks which variables and functions hold a store path, respecting function scope. */
class Tainted {
  /** Exported names, which any file may import. */
  exported = new Set();
  /** Source file → its own top-level names and class fields. */
  topLevel = new Map();
  /** Function node → names inside it. */
  local = new Map();
  declared = new Map();

  scopeOf(node, name) {
    for (let at = node.parent; at; at = at.parent) {
      if (!functionLike(at)) continue;
      if (!this.declared.has(at)) this.declared.set(at, declaredNames(at));
      if (this.declared.get(at).has(name)) return at;
    }
    return null;
  }

  has(identifier) {
    const scope = this.scopeOf(identifier, identifier.text);
    if (scope) return Boolean(this.local.get(scope)?.has(identifier.text));
    const own = this.topLevel.get(identifier.getSourceFile());
    return Boolean(own?.has(identifier.text)) || this.exported.has(identifier.text);
  }

  hasField(access) {
    const own = this.topLevel.get(access.getSourceFile());
    return Boolean(own?.has(`this.${access.name.text}`));
  }

  /** @returns whether this is news */
  addTopLevel(source, name, isExported) {
    if (!name) return false;
    if (!this.topLevel.has(source)) this.topLevel.set(source, new Set());
    const own = this.topLevel.get(source);
    if (own.has(name)) return false;
    own.add(name);
    if (isExported) this.exported.add(name);
    return true;
  }

  /** @returns whether this is news */
  add(scope, name) {
    if (!name) return false;
    if (!this.local.has(scope)) this.local.set(scope, new Set());
    const set = this.local.get(scope);
    if (set.has(name)) return false;
    set.add(name);
    return true;
  }
}

/** Is this declaration, or the statement it is in, exported? */
function isExported(node) {
  for (let at = node; at && !ts.isSourceFile(at); at = at.parent) {
    if (ts.canHaveModifiers(at)) {
      return Boolean(
        ts.getModifiers(at)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      );
    }
  }
  return false;
}

const isField = (node) =>
  ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword;

/** Does this expression build or pass on a store path? */
function carriesPath(node, names, tainted) {
  let found = false;
  const visit = (child) => {
    if (found || functionLike(child)) return;
    if (ts.isStringLiteralLike(child) || child.kind === ts.SyntaxKind.TemplateTail) {
      if (names.has(child.text.split("/").at(-1))) found = true;
    } else if (ts.isIdentifier(child)) {
      const { parent } = child;
      const isKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === child) ||
        (ts.isPropertyAssignment(parent) && parent.name === child);
      if (!isKey && tainted.has(child)) found = true;
    } else if (isField(child) && tainted.hasField(child)) {
      found = true;
    }
    if (!found) ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** Only path-building expressions pass a path on; a read's result does not. */
function isPathExpression(node) {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return isPathExpression(node.expression);
  }
  if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
    return Boolean(node.expression) && isPathExpression(node.expression);
  }
  if (ts.isConditionalExpression(node)) {
    return isPathExpression(node.whenTrue) || isPathExpression(node.whenFalse);
  }
  if (ts.isBinaryExpression(node)) {
    return isPathExpression(node.left) || isPathExpression(node.right);
  }
  if (ts.isCallExpression(node)) {
    const name = ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : node.expression.getText();
    return (
      /^(join|resolve|normalize|pipe|runSync|runPromise)$/.test(name) || /path|file|dir/i.test(name)
    );
  }
  return (
    ts.isIdentifier(node) ||
    isField(node) ||
    ts.isStringLiteralLike(node) ||
    ts.isTemplateExpression(node)
  );
}

/**
 * @param {Record<string, string>} files repo path → source
 * @param {Set<string>} names store file names
 * @returns {{ file: string, line: number, call: string, text: string }[]}
 */
export function findDirectStoreAccess(files, names) {
  const sources = Object.entries(files).map(([path, text]) => parse(path, text));
  const tainted = new Tainted();
  const passes = (node) => isPathExpression(node) && carriesPath(node, names, tainted);

  /** Same-file functions by name, to follow a path into a parameter. */
  const functionsIn = new Map(
    sources.map((source) => {
      const found = new Map();
      const visit = (node) => {
        if (functionLike(node) && functionName(node)) found.set(functionName(node), node);
        ts.forEachChild(node, visit);
      };
      visit(source);
      return [source, found];
    })
  );

  for (let changed = true; changed;) {
    changed = false;
    for (const source of sources) {
      const add = (scope, name, declaration) => {
        const news = scope
          ? tainted.add(scope, name)
          : tainted.addTopLevel(source, name, isExported(declaration));
        if (news) changed = true;
      };
      const visit = (node, owner) => {
        const inside = functionLike(node) && functionName(node) ? node : owner;
        if (functionLike(node) && node.body && !ts.isBlock(node.body) && passes(node.body)) {
          add(tainted.scopeOf(node, functionName(node)), functionName(node), node);
        }
        if (ts.isReturnStatement(node) && node.expression && owner && passes(node.expression)) {
          add(tainted.scopeOf(owner, functionName(owner)), functionName(owner), owner);
        }
        if (
          ts.isVariableDeclaration(node) &&
          node.initializer &&
          ts.isIdentifier(node.name) &&
          passes(node.initializer)
        ) {
          add(tainted.scopeOf(node, node.name.text), node.name.text, node);
        }
        if (ts.isParameter(node) && node.initializer && ts.isIdentifier(node.name)) {
          if (passes(node.initializer)) add(node.parent, node.name.text);
        }
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isField(node.left) &&
          passes(node.right)
        ) {
          add(null, `this.${node.left.name.text}`, null);
        }
        if (ts.isPropertyDeclaration(node) && node.initializer && passes(node.initializer)) {
          add(null, `this.${node.name.getText()}`, null);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const target = functionsIn.get(source).get(node.expression.text);
          target?.parameters.forEach((parameter, index) => {
            const argument = node.arguments[index];
            if (argument && ts.isIdentifier(parameter.name) && passes(argument)) {
              add(target, parameter.name.text);
            }
          });
        }
        ts.forEachChild(node, (child) => visit(child, inside));
      };
      visit(source, null);
    }
  }

  const hits = [];
  for (const source of sources) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : node.expression.getText();
        if (FS_CALLS.has(callee) && node.arguments.length > 0) {
          const pathArguments = /^(rename|copyFile|cp)/.test(callee)
            ? node.arguments.slice(0, 2)
            : node.arguments.slice(0, 1);
          if (pathArguments.some((argument) => carriesPath(argument, names, tainted))) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            hits.push({
              file: source.fileName,
              line: line + 1,
              call: callee,
              text: node.getText().replace(/\s+/g, " ").replace("( ", "(").slice(0, 120),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return hits;
}

export function applyAllowed(hits, allowed) {
  const matches = (entry, hit) => entry.file === hit.file && hit.text.startsWith(entry.text);
  return {
    refused: hits.filter((hit) => !allowed.some((entry) => matches(entry, hit))),
    unused: allowed.filter((entry) => !hits.some((hit) => matches(entry, hit))),
  };
}

export function collectSources(root) {
  const files = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (["node_modules", "dist", ".git", ".next", "test-utils", "testing"].includes(name))
        continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.(test|d)\.(ts|tsx|mjs)$/.test(name)) {
        files[relative(root, path)] = readFileSync(path, "utf8");
      }
    }
  };
  for (const dir of ["src", "packages", "apps/dashboard/src"]) walk(join(root, dir));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("..", import.meta.url).pathname;
  const allowlist = readAllowlist(
    readFileSync(join(root, "packages/clawql-core/src/utils/postgres-json-state.ts"), "utf8")
  );
  const names = storeNames(allowlist, ["instances.json", "gateways.json"]);
  const hits = findDirectStoreAccess(collectSources(root), names);
  const { refused, unused } = applyAllowed(hits, ALLOWED);
  if (refused.length > 0) {
    console.error("These calls bypass the state helper for a store that lives in Postgres:");
    for (const hit of refused) console.error(`  ${hit.file}:${hit.line} ${hit.text}`);
    console.error(
      "Use readJsonObjectFile / updateJsonObject, or take the store off the Postgres allowlist" +
        " and explain it in docs/ops/state-stores-still-on-disk.md."
    );
  }
  for (const entry of unused) {
    console.error(`Remove the ALLOWED entry that matches nothing: ${entry.file} ${entry.text}`);
  }
  if (refused.length > 0 || unused.length > 0) process.exit(1);
  console.log("check:state-direct-reads ok");
}

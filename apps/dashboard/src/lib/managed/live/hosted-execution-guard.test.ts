import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";
import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import { runRecordedCommand } from "@/lib/managed/live/agent-chat-command-result";
import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
  HostedExecutionBlockedError,
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const CHILD_PROCESS_ALLOWLIST: ReadonlyArray<{ readonly file: string; readonly reason: string }> = [
  {
    file: "lib/k8s-sync.ts",
    reason: "Dashboard vault sync shells out to kubectl; it is not Agent Chat execution.",
  },
  {
    file: "lib/managed/live/local-inference-hardware.ts",
    reason: "T06",
  },
  {
    file: "lib/managed/live/local-inference-mesh.ts",
    reason: "T06",
  },
];

async function walkTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkTsFiles(path)));
      continue;
    }
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) continue;
    files.push(path);
  }
  return files;
}

describe("hosted execution guard", () => {
  it("is true exactly when managed multi-tenant mode is true", async () => {
    const cases: NodeJS.ProcessEnv[] = [
      {},
      { CLAWQL_MANAGED_MULTI_TENANT: "0" },
      { CLAWQL_MANAGED_MULTI_TENANT: "1" },
      { CLAWQL_MANAGED_MULTI_TENANT: "true" },
      { CLAWQL_MANAGED_ORG_ID: "org_hosted" },
      { NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID: "org_hosted" },
      {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
        CLAWQL_HOSTED_EXECUTION: "0",
        CLAWQL_ALLOW_HOST_EXECUTION: "1",
      },
    ];
    for (const env of cases) {
      const multi = await Effect.runPromise(isManagedMultiTenantModeEffect(env));
      expect(isHostedExecutionBlocked(env), JSON.stringify(env)).toBe(multi);
    }
  });

  it("cannot be turned off in hosted mode by env, setting, or parameter", () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_HOSTED_EXECUTION_GUARD: "0",
      CLAWQL_ALLOW_HOST_EXECUTION: "1",
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "0",
    };
    expect(isHostedExecutionBlocked(env)).toBe(true);
    expect(() => assertHostExecutionAllowed("probe", env)).toThrow(HostedExecutionBlockedError);
    expect(HOSTED_EXECUTION_BLOCKED_CODE).toBe("hosted_execution_blocked");
    expect(HOSTED_EXECUTION_BLOCKED_MESSAGE).toBe(
      "Connect your computer to run code. Ontologiql's servers never run it."
    );
  });

  it("blocks recorded commands before a process starts", async () => {
    await expect(
      runRecordedCommand({
        cwd: "/tmp",
        command: "printf should-not-run",
        sessionId: "acs_guard",
        orgId: "org_guard",
        env: { CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);
  });

  it("returns from the default runner without starting anything when hosted", async () => {
    const url = await ensureDefaultAgentChatRunner({
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_AGENT_CHAT_RUNNER_URL: "",
    });
    expect(url).toBeNull();
  });

  it("requires every spawn, exec, and execFile call to follow the guard in the same function", async () => {
    const files = await walkTsFiles(SRC_ROOT);
    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      if (
        !/from ["']node:child_process["']/.test(text) &&
        !/from ["']child_process["']/.test(text)
      ) {
        continue;
      }
      const rel = relative(SRC_ROOT, file).replaceAll("\\", "/");
      const allowed = CHILD_PROCESS_ALLOWLIST.find((row) => row.file === rel);
      if (allowed) {
        expect(allowed.reason.trim().length).toBeGreaterThan(0);
        continue;
      }
      offenders.push(...unguardedProcessCalls(rel, text));
    }
    expect(offenders).toEqual([]);
  });
});

const PROCESS_CALLS = new Set([
  "spawn",
  "exec",
  "execFile",
  "spawnSync",
  "execSync",
  "execFileSync",
]);
const GUARD_CALLS = new Set(["assertHostExecutionAllowed", "isHostedExecutionBlocked"]);

function unguardedProcessCalls(rel: string, text: string): string[] {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const offenders: string[] = [];
  const aliases = new Map<string, string>();
  const imported = childProcessImports(source);

  const visitAliases = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === "promisify" &&
      node.initializer.arguments[0] &&
      ts.isIdentifier(node.initializer.arguments[0]) &&
      PROCESS_CALLS.has(node.initializer.arguments[0].text)
    ) {
      aliases.set(node.name.text, node.initializer.arguments[0].text);
    }
    ts.forEachChild(node, visitAliases);
  };
  visitAliases(source);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const called = processCallName(node, aliases, imported);
      if (called) {
        const fn = enclosingFunction(node);
        if (!fn || !callIsGuarded(node, source)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          offenders.push(`${rel}:${line + 1} ${called}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return offenders;
}

function childProcessImports(source: ts.SourceFile): Set<string> {
  const imported = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const spec = statement.moduleSpecifier.text;
    if (spec !== "node:child_process" && spec !== "child_process") continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) imported.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) imported.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) imported.add(element.name.text);
    }
  }
  return imported;
}

function processCallName(
  node: ts.CallExpression,
  aliases: ReadonlyMap<string, string>,
  imported: ReadonlySet<string>
): string | null {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    if (imported.has(callee.text) && PROCESS_CALLS.has(callee.text)) return callee.text;
    const aliased = aliases.get(callee.text);
    if (aliased) return aliased;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    imported.has(callee.expression.text) &&
    ts.isIdentifier(callee.name) &&
    PROCESS_CALLS.has(callee.name.text)
  ) {
    return callee.name.text;
  }
  return null;
}

function callIsGuarded(node: ts.CallExpression, source: ts.SourceFile): boolean {
  const callStart = node.getStart(source);
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current) && functionCallsGuardBefore(current, callStart)) return true;
    current = current.parent;
  }
  return false;
}

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | null {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current)) return current;
    current = current.parent;
  }
  return null;
}

function functionCallsGuardBefore(fn: ts.SignatureDeclaration, callStart: number): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (
      ts.isCallExpression(node) &&
      node.getStart() < callStart &&
      ts.isIdentifier(node.expression) &&
      GUARD_CALLS.has(node.expression.text)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return found;
}

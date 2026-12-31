/**
 * Looks for a file, npm script or make target that a command names and the repository does
 * not have. It runs nothing, so it also covers commands that cannot run here. Finding no
 * problem does not mean the command works.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";

const PLACEHOLDER_PATH = /[<>{}*$…]|\.\.\.|^\/|^~|^@/;

function words(statement) {
  return (statement.match(/"[^"]*"|'[^']*'|[^\s;&|]+|[;&|]+/g) ?? []).map((w) =>
    w.replace(/^(["'])(.*)\1$/, "$2")
  );
}

function scriptsOf(root, dir) {
  const file = join(root, dir, "package.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")).scripts ?? {};
}

function makeTargets(root) {
  const text = existsSync(join(root, "Makefile"))
    ? readFileSync(join(root, "Makefile"), "utf8")
    : "";
  return new Set([...text.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((m) => m[1]));
}

function optionValue(args, names) {
  for (let i = 0; i < args.length; i += 1) {
    if (names.includes(args[i])) return args[i + 1];
    const m = /^(--[\w-]+)=(.+)$/.exec(args[i]);
    if (m && names.includes(m[1])) return m[2];
  }
  return undefined;
}

export function staticProblem(statement, { root, cwd = "" }) {
  const list = words(statement);
  const at = (path) => normalize(join(cwd, path));
  const missing = (path) =>
    path && !PLACEHOLDER_PATH.test(path) && !existsSync(join(root, at(path)))
      ? `${at(path)} is not in the repository`
      : null;

  while (/^[A-Z_][A-Z0-9_]*=/.test(list[0] ?? "")) list.shift();
  const [tool, ...args] = list;
  if ((tool === "npm" && ["run", "test"].includes(args[0])) || (tool === "pnpm" && args[0])) {
    const name = args[0] === "run" ? args[1] : args[0];
    const workspace = optionValue(args, ["-w", "--workspace"]);
    const dir = workspace ? `packages/${workspace}` : at(optionValue(args, ["--prefix"]) ?? ".");
    const scripts = scriptsOf(root, dir);
    if (!scripts) return `${dir}/package.json is not in the repository`;
    if (!scripts[name])
      return `${dir === "." ? "the root" : dir} package.json has no "${name}" script`;
    return null;
  }
  if (tool === "make" && args[0] && !makeTargets(root).has(args[0])) {
    return `the Makefile has no "${args[0]}" target`;
  }
  if (tool === "cd")
    return args[0] === "ClawQL" ? null : missing(args[0]?.replace(/^ClawQL\//, ""));
  if (["bash", "sh", "node", "python3"].includes(tool)) {
    return args[0]?.startsWith("-") ? null : missing(args[0]);
  }
  if (/^(?:\.\.?\/|scripts\/|docs\/)/.test(tool ?? "")) return missing(tool);
  if (tool === "cp") return missing(args.find((arg) => !arg.startsWith("-")));
  if (tool === "helm" || (tool === "docker" && args[0] === "compose")) {
    for (const [i, arg] of args.entries()) {
      const named = ["-f", "--values"].includes(args[i - 1]) || /^(?:\.\/|manifests\/)/.test(arg);
      if (!named || /^(?:my-|your-|values)/.test(arg)) continue;
      const problem = missing(arg);
      if (problem) return problem;
    }
  }
  if (tool === "kubectl" && args[0] === "apply") {
    const file = optionValue(args, ["-f"]);
    return file?.includes("/") && !/^https?:/.test(file) ? missing(file) : null;
  }
  return null;
}

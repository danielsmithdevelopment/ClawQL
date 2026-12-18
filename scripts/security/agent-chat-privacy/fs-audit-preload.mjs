/**
 * Node preload: record open/read/access paths so the privacy suite can prove
 * decoy credential files were never touched. Parent sets
 * CLAWQL_PRIVACY_FS_AUDIT_PATH to a writable file (truncated at start).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";

const reportPath = process.env.CLAWQL_PRIVACY_FS_AUDIT_PATH?.trim();
if (!reportPath) {
  throw new Error("CLAWQL_PRIVACY_FS_AUDIT_PATH is required for fs-audit-preload");
}

const appendFileSync = fs.appendFileSync.bind(fs);
/** @type {Set<string>} */
const seen = new Set();

function record(pathLike) {
  if (pathLike == null) return;
  const text = typeof pathLike === "string" ? pathLike : String(pathLike);
  if (!text || text === "undefined") return;
  // Never record the audit log itself.
  if (text === reportPath) return;
  if (seen.has(text)) return;
  seen.add(text);
  try {
    appendFileSync(reportPath, `${text}\n`, "utf8");
  } catch {
    /* parent owns the report file */
  }
}

function wrap(fn) {
  return function audited(...args) {
    record(args[0]);
    return fn.apply(this, args);
  };
}

for (const name of [
  "openSync",
  "readFileSync",
  "statSync",
  "lstatSync",
  "accessSync",
  "existsSync",
]) {
  if (typeof fs[name] === "function") {
    fs[name] = wrap(fs[name]);
  }
}

for (const name of ["open", "readFile", "access", "stat", "lstat", "read"]) {
  if (typeof fsp[name] === "function") {
    fsp[name] = wrap(fsp[name]);
  }
}

for (const name of ["open", "readFile", "access", "stat", "lstat"]) {
  if (typeof fs[name] === "function") {
    fs[name] = wrap(fs[name]);
  }
}

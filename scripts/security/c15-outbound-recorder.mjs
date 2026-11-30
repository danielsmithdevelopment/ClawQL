/**
 * C15 outbound recorder — load into dist/server-http.js via:
 *   NODE_OPTIONS='--import ./scripts/security/c15-outbound-recorder.mjs'
 *
 * Records every DNS lookup and TCP/TLS connect destination. Optional fault
 * injection: CLAWQL_C15_INJECT_OUTBOUND=<url> triggers one fetch after listen.
 *
 * Destinations are appended as JSON lines to CLAWQL_C15_RECORD_PATH.
 *
 * Uses createRequire so we can patch the mutable CJS exports (ESM namespace
 * imports of node:net are read-only).
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const net = require("net");
const tls = require("tls");
const dns = require("dns");
const http = require("http");
const https = require("https");

const recordPath = process.env.CLAWQL_C15_RECORD_PATH?.trim() || "";
const injectUrl = process.env.CLAWQL_C15_INJECT_OUTBOUND?.trim() || "";

function record(event) {
  if (!recordPath) return;
  try {
    mkdirSync(dirname(recordPath), { recursive: true });
    appendFileSync(recordPath, `${JSON.stringify({ t: Date.now(), ...event })}\n`, "utf8");
  } catch {
    /* never break the server for recorder I/O */
  }
}

function hostFromArgs(host, options) {
  if (typeof host === "string" && host) return host;
  if (options && typeof options === "object") {
    if (typeof options.host === "string" && options.host) return options.host;
    if (typeof options.hostname === "string" && options.hostname) return options.hostname;
  }
  return "";
}

function portFromArgs(port, options) {
  if (typeof port === "number" && Number.isFinite(port)) return port;
  if (options && typeof options === "object" && typeof options.port === "number") return options.port;
  return null;
}

function wrapConnect(original, proto) {
  return function patchedConnect(...args) {
    let host = "";
    let port = null;
    if (typeof args[0] === "object" && args[0] !== null) {
      host = hostFromArgs("", args[0]);
      port = portFromArgs(null, args[0]);
    } else {
      port = typeof args[0] === "number" ? args[0] : null;
      host = typeof args[1] === "string" ? args[1] : hostFromArgs("", args[2]);
      if (port === null) port = portFromArgs(null, args[1]);
    }
    record({ kind: "connect", proto, host, port });
    return original.apply(this, args);
  };
}

function wrapLookup(original) {
  return function patchedLookup(hostname, ...rest) {
    record({ kind: "dns", host: String(hostname || "") });
    return original.call(this, hostname, ...rest);
  };
}

net.connect = wrapConnect(net.connect, "tcp");
net.createConnection = wrapConnect(net.createConnection, "tcp");
tls.connect = wrapConnect(tls.connect, "tls");
dns.lookup = wrapLookup(dns.lookup);
if (dns.promises?.lookup) {
  const orig = dns.promises.lookup.bind(dns.promises);
  dns.promises.lookup = async function patchedLookup(hostname, options) {
    record({ kind: "dns", host: String(hostname || "") });
    return orig(hostname, options);
  };
}

const origHttpRequest = http.request;
http.request = function patchedHttpRequest(urlOrOpts, ...rest) {
  try {
    const opts = typeof urlOrOpts === "string" ? new URL(urlOrOpts) : urlOrOpts;
    const host = opts?.hostname || opts?.host || (opts instanceof URL ? opts.hostname : "");
    const port = opts?.port || (opts instanceof URL ? opts.port : "") || null;
    record({
      kind: "http",
      proto: "http",
      host: String(host || ""),
      port: port ? Number(port) : null,
    });
  } catch {
    record({ kind: "http", proto: "http", host: String(urlOrOpts), port: null });
  }
  return origHttpRequest.call(this, urlOrOpts, ...rest);
};

const origHttpsRequest = https.request;
https.request = function patchedHttpsRequest(urlOrOpts, ...rest) {
  try {
    const opts = typeof urlOrOpts === "string" ? new URL(urlOrOpts) : urlOrOpts;
    const host = opts?.hostname || opts?.host || (opts instanceof URL ? opts.hostname : "");
    const port = opts?.port || (opts instanceof URL ? opts.port : "") || null;
    record({
      kind: "http",
      proto: "https",
      host: String(host || ""),
      port: port ? Number(port) : null,
    });
  } catch {
    record({ kind: "http", proto: "https", host: String(urlOrOpts), port: null });
  }
  return origHttpsRequest.call(this, urlOrOpts, ...rest);
};

const origFetch = globalThis.fetch?.bind(globalThis);
if (typeof origFetch === "function") {
  globalThis.fetch = async function patchedFetch(input, init) {
    try {
      const url =
        typeof input === "string"
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(String(input?.url || input));
      record({
        kind: "fetch",
        proto: url.protocol.replace(":", ""),
        host: url.hostname,
        port: url.port ? Number(url.port) : null,
        path: url.pathname,
      });
    } catch {
      record({ kind: "fetch", host: String(input), port: null });
    }
    return origFetch(input, init);
  };
}

if (recordPath) {
  writeFileSync(recordPath, "", "utf8");
  record({ kind: "recorder_ready", host: "local", port: null });
}

/**
 * Fault injection: after the process has been up briefly, attempt one outbound
 * fetch the operator did not configure. The C15 assertion must go red when this
 * env is set (positive control for the recorder).
 */
if (injectUrl && typeof origFetch === "function") {
  const kick = () => {
    record({ kind: "fault_inject", host: injectUrl, port: null });
    origFetch(injectUrl, { signal: AbortSignal.timeout(1500) }).catch(() => {
      /* expected to fail in netns / without route */
    });
  };
  setTimeout(kick, 800);
}

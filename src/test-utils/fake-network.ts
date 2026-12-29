import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterAll, beforeAll, beforeEach } from "vitest";

/**
 * A fake network for tests of requests that the server makes. Nothing leaves the machine:
 * - `dns.lookup` is replaced. Unknown names fail with ENOTFOUND.
 * - Any socket to an address other than 127.0.0.1 is noted in `egress` and stopped before it
 *   connects. So `egress` proves an allowed address was really dialled, and a hit on
 *   `httpTarget` or `tcpTarget` proves an internal address was reached.
 */
const nodeRequire = createRequire(import.meta.url);
const dnsMod = nodeRequire("node:dns") as typeof import("node:dns");
const netMod = nodeRequire("node:net") as typeof import("node:net");
export const PUBLIC_IP = "93.184.216.34";
const answers = new Map<string, string[]>();
export const lookups: string[] = [];
export const egress: string[] = [];
const realLookup = dnsMod.lookup;
const realConnect = netMod.Socket.prototype.connect;
const isLoop = (a: string) => a === "127.0.0.1";

/** Each call to lookup consumes one answer; the last one repeats. */
export function dnsAnswers(host: string, ...ips: string[]) {
  answers.set(host, ips);
}
function installHarness() {
  const fake = (host: string, o: unknown, c?: unknown) => {
    const cb = (typeof o === "function" ? o : c) as (...a: unknown[]) => void;
    const opts = (typeof o === "object" && o !== null ? o : {}) as { all?: boolean };
    const list = answers.get(host.toLowerCase());
    const ip = isLoop(host) ? host : list && (list.length > 1 ? list.shift()! : list[0]!);
    lookups.push(`${host}->${ip ?? "ENOTFOUND"}`);
    if (!ip) {
      const e = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      process.nextTick(() => cb(e));
      return;
    }
    const family = ip.includes(":") ? 6 : 4;
    process.nextTick(() => (opts.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family)));
  };
  (dnsMod as { lookup: unknown }).lookup = fake;
  (dnsMod.promises as { lookup: unknown }).lookup = (h: string, o?: object) =>
    new Promise((res, rej) =>
      fake(h, { ...o, all: true }, (e: unknown, l: { address: string; family: number }[]) =>
        e ? rej(e) : res((o as { all?: boolean })?.all ? l : l[0])
      )
    );
  syncBuiltinESMExports();
  netMod.Socket.prototype.connect = function (this: import("node:net").Socket, ...args: unknown[]) {
    const holder = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    const opts = holder[0] as { host?: string; port?: number; path?: string; lookup?: unknown };
    if (opts && typeof opts === "object" && !opts.path) {
      const host = String(opts.host ?? "127.0.0.1");
      if (netMod.isIP(host) && !isLoop(host)) {
        egress.push(`${host}:${opts.port}`);
        process.nextTick(() => this.destroy(new Error(`harness: aborted egress to ${host}`)));
        return this;
      }
      const inner = (opts.lookup ?? dnsMod.lookup) as typeof fake;
      holder[0] = {
        ...opts,
        lookup: (h: string, o: unknown, cb: (...a: unknown[]) => void) =>
          inner(h, o, (e: unknown, a: unknown, f: unknown) => {
            const ips = Array.isArray(a)
              ? a.map((x: { address: string }) => x.address)
              : [String(a)];
            if (!e && ips.some((ip) => !isLoop(ip))) {
              egress.push(`${ips.join(",")}:${opts.port}`);
              return cb(new Error(`harness: aborted egress to ${ips.join(",")}`));
            }
            return cb(e, a, f);
          }),
      };
    }
    return (realConnect as (...a: unknown[]) => import("node:net").Socket).apply(this, args);
  } as never;
}
function uninstallHarness() {
  (dnsMod as { lookup: unknown }).lookup = realLookup;
  syncBuiltinESMExports();
  netMod.Socket.prototype.connect = realConnect;
}
function resetHarness() {
  answers.clear();
  lookups.length = 0;
  egress.length = 0;
}
export type Hit = { method: string; url: string; headers: Record<string, unknown>; body: string };
export async function httpTarget(
  handler: (h: Hit, res: import("node:http").ServerResponse) => void = (_h, res) => {
    res.setHeader("content-type", "text/plain");
    res.end("INTERNAL-SECRET");
  }
) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const h = { method: req.method!, url: req.url!, headers: { ...req.headers }, body };
      hits.push(h);
      handler(h, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    hits,
    port,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
/** Raw TCP listener: proves a connection (and TLS ClientHello) reached loopback on https-only paths. */
export async function tcpTarget() {
  const first: string[] = [];
  const server = netMod.createServer((s) => {
    s.on("error", () => undefined);
    s.once("data", (d) => {
      first.push(d[0] === 0x16 ? "tls-client-hello" : d.toString("latin1").slice(0, 40));
      s.destroy();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { hits: first, port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Call once at the top of a test file. */
export function useFakeNetwork(): void {
  beforeAll(installHarness);
  afterAll(uninstallHarness);
  beforeEach(resetHarness);
}

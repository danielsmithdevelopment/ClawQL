#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:13040";
const started = Date.now();
const durationMs = 10 * 60 * 1000;
const latencies = [];
let ok = 0;
let err = 0;

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return cookies.map((c) => c.split(";")[0]).join("; ");
}

const cookie = await login();

async function one() {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE}/api/managed/settings`, { headers: { cookie } });
    latencies.push(Date.now() - t0);
    if (res.status === 200) ok += 1;
    else err += 1;
  } catch {
    latencies.push(Date.now() - t0);
    err += 1;
  }
}

const workers = Array.from({ length: 50 }, async () => {
  while (Date.now() - started < durationMs) {
    await one();
    await new Promise((r) => setTimeout(r, 50));
  }
});
await Promise.all(workers);
latencies.sort((a, b) => a - b);
const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? null;
const report = {
  durationMs: Date.now() - started,
  requests: latencies.length,
  ok,
  err,
  errorRate: latencies.length ? err / latencies.length : 1,
  p95Ms: p95,
  targetP95Ms: 2000,
};
mkdirSync(`${evidenceDir}/OPS/OPS-09`, { recursive: true });
writeFileSync(`${evidenceDir}/OPS/OPS-09/load.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));

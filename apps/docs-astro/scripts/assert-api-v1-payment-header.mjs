/**
 * Smoke: /api/v1 Function sets a single PAYMENT-REQUIRED that base64-decodes to JSON.
 * Catches the case-insensitive Headers merge of PAYMENT-REQUIRED + Payment-Required.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mod = await import(
  pathToFileURL(path.join(__dirname, "../functions/api/v1.ts")).href
);

const req = new Request("https://clawql-docs-astro.pages.dev/api/v1", {
  headers: {
    "X-Forwarded-Host": "docs.ontologiql.com",
    "X-Forwarded-Proto": "https",
  },
});
const res = await mod.onRequestGet({ request: req });
if (res.status !== 402) {
  console.error(`expected 402 got ${res.status}`);
  process.exit(1);
}
if (res.headers.get("X-Robots-Tag")) {
  console.error("proxy path must not set X-Robots-Tag noindex");
  process.exit(1);
}

const paymentRequired = res.headers.get("PAYMENT-REQUIRED");
if (!paymentRequired) {
  console.error("missing PAYMENT-REQUIRED");
  process.exit(1);
}
if (paymentRequired.includes(",")) {
  console.error(
    "PAYMENT-REQUIRED looks merged with another value (comma present) — check Payment-Required collision",
    paymentRequired.slice(0, 80),
  );
  process.exit(1);
}

let decoded;
try {
  decoded = JSON.parse(Buffer.from(paymentRequired, "base64").toString("utf8"));
} catch (e) {
  console.error("PAYMENT-REQUIRED is not base64 JSON:", e.message);
  process.exit(1);
}
if (decoded.x402Version !== 2 || !Array.isArray(decoded.accepts)) {
  console.error("decoded PAYMENT-REQUIRED missing x402Version/accepts", decoded);
  process.exit(1);
}

const www = res.headers.get("WWW-Authenticate") ?? "";
if (!/payment/i.test(www)) {
  console.error("WWW-Authenticate missing Payment challenge");
  process.exit(1);
}

const body = await res.json();
if (!Array.isArray(body.payment) || !body.payment.length) {
  console.error("JSON body should carry MPP payment[] (header no longer does)");
  process.exit(1);
}
if (decoded.resource?.url !== "https://docs.ontologiql.com/api/v1") {
  console.error(
    "PAYMENT-REQUIRED resource.url must use allowlisted X-Forwarded-Host origin",
    decoded.resource?.url,
  );
  process.exit(1);
}
if (!String(body.x402Probe?.documentation ?? "").startsWith("https://docs.ontologiql.com/")) {
  console.error("JSON documentation URL must use forwarded origin", body.x402Probe);
  process.exit(1);
}

// Direct pages.dev (no trusted forwarded host) → noindex + pages.dev origin
const direct = await mod.onRequestGet({
  request: new Request("https://clawql-docs-astro.pages.dev/api/v1"),
});
const directPr = direct.headers.get("PAYMENT-REQUIRED");
const directDecoded = JSON.parse(
  Buffer.from(directPr, "base64").toString("utf8"),
);
if (!String(directDecoded.resource?.url ?? "").includes("clawql-docs-astro.pages.dev")) {
  console.error("direct pages.dev should keep pages.dev resource url");
  process.exit(1);
}
if (!/noindex/i.test(direct.headers.get("X-Robots-Tag") ?? "")) {
  console.error("direct pages.dev must set X-Robots-Tag: noindex");
  process.exit(1);
}

// Injected / untrusted forwarded host must be ignored
const injected = await mod.onRequestGet({
  request: new Request("https://clawql-docs-astro.pages.dev/api/v1", {
    headers: { "X-Forwarded-Host": "evil.example" },
  }),
});
const injPr = JSON.parse(
  Buffer.from(injected.headers.get("PAYMENT-REQUIRED"), "base64").toString("utf8"),
);
if (String(injPr.resource?.url ?? "").includes("evil.example")) {
  console.error("untrusted X-Forwarded-Host must not become origin");
  process.exit(1);
}

// Legacy docs.clawql.com redirect is OFF by default and redirects 308 only when enabled
const originMod = await import(
  pathToFileURL(path.join(__dirname, "../functions/request-origin.ts")).href
);
const legacyReq = new Request("https://docs.clawql.com/getting-started/cloud?tab=1");
const offRes = originMod.legacyDocsRedirectResponse(legacyReq, {});
if (offRes !== null) {
  console.error("legacy docs.clawql.com must NOT redirect when flag is unset/off", offRes.status);
  process.exit(1);
}
const offExplicit = originMod.legacyDocsRedirectResponse(legacyReq, {
  CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "false",
});
if (offExplicit !== null) {
  console.error("legacy docs.clawql.com must NOT redirect when flag is false", offExplicit.status);
  process.exit(1);
}
const legacyRes = originMod.legacyDocsRedirectResponse(legacyReq, {
  CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: "true",
});
if (
  !legacyRes ||
  legacyRes.status !== 308 ||
  legacyRes.headers.get("location") !== "https://docs.ontologiql.com/getting-started/cloud?tab=1"
) {
  console.error(
    "legacy docs.clawql.com must redirect 308 page-by-page to docs.ontologiql.com when enabled",
    legacyRes?.status,
    legacyRes?.headers.get("location"),
  );
  process.exit(1);
}

console.log("assert-api-v1-payment-header: ok");

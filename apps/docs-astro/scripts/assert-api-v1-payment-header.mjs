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

const req = new Request("https://docs.clawql.com/api/v1");
const res = await mod.onRequestGet({ request: req });
if (res.status !== 402) {
  console.error(`expected 402 got ${res.status}`);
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

console.log("assert-api-v1-payment-header: ok");

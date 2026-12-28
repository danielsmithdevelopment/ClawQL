import express from "express";
import { createServer, type Server } from "node:http";
import { resetAbuseProtectionStateForTests } from "clawql-auth";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachProvisioningRoutes } from "./http.js";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

async function startTestApp(env: NodeJS.ProcessEnv): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  attachProvisioningRoutes(app, { basePath: "/payments", env });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("POST /payments/checkout/session sign-up abuse limits", () => {
  beforeEach(() => {
    resetAbuseProtectionStateForTests();
  });

  afterEach(() => {
    resetAbuseProtectionStateForTests();
  });

  it("blocks disposable email domains and rate-limits bursts from one IP or plus-tagged base address", async () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_SELF_SERVE_CHECKOUT: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_SIGNUP_MAX_PER_EMAIL_PER_HOUR: "2",
      CLAWQL_SIGNUP_MAX_PER_IP_PER_HOUR: "3",
    };
    const { server, baseUrl } = await startTestApp(env);
    try {
      // 1. Throwaway email domain rejected with 400 disposable_email_blocked.
      const disp = await fetch(`${baseUrl}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.1",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Burner Co",
          ownerEmail: "Founder@MAILINATOR.COM",
          successUrl: "https://cloud.ontologiql.com/?checkout=ok",
          cancelUrl: "https://ontologiql.com/signup",
        }),
      });
      expect(disp.status).toBe(400);
      const dispBody = (await disp.json()) as { code?: string };
      expect(dispBody.code).toBe("disposable_email_blocked");

      // 2. Two sign-ups with plus-tagged variants of the same base email consume the email cap (2/hr),
      //    reaching Stripe-not-configured (503) after passing abuse checks.
      for (const email of ["Alice+One@Company.COM", "ALICE+two@company.com"]) {
        const res = await fetch(`${baseUrl}/payments/checkout/session`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.2",
          },
          body: JSON.stringify({
            plan: "clock-small",
            orgName: "Company",
            ownerEmail: email,
            successUrl: "https://cloud.ontologiql.com/?checkout=ok",
            cancelUrl: "https://ontologiql.com/signup",
          }),
        });
        expect(res.status).toBe(503);
      }

      // 3rd attempt for Alice+three@company.com (even from another IP!) is rate-limited (429).
      const emailBlocked = await fetch(`${baseUrl}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.99",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Company",
          ownerEmail: "alice+three@company.com",
          successUrl: "https://cloud.ontologiql.com/?checkout=ok",
          cancelUrl: "https://ontologiql.com/signup",
        }),
      });
      expect(emailBlocked.status).toBe(429);
      expect(Number(emailBlocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

      // 3. Per-IP cap (3/hr): IP 198.51.100.2 already made 2 requests; 1 more passes to 503, 4th gets 429.
      const thirdFromIp = await fetch(`${baseUrl}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.2",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Other Co",
          ownerEmail: "bob@other.com",
          successUrl: "https://cloud.ontologiql.com/?checkout=ok",
          cancelUrl: "https://ontologiql.com/signup",
        }),
      });
      expect(thirdFromIp.status).toBe(503);

      const fourthFromIp = await fetch(`${baseUrl}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.2",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Third Co",
          ownerEmail: "carol@third.com",
          successUrl: "https://cloud.ontologiql.com/?checkout=ok",
          cancelUrl: "https://ontologiql.com/signup",
        }),
      });
      expect(fourthFromIp.status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});

/**
 * T31 Step 6 — Two-gateway alternating requests & EVT-06 once-only processing
 * against shared Postgres `clawql_state`.
 *
 * Boots TWO independent `createMcpHttpApp` HTTP servers (`gatewayA` and `gatewayB`)
 * on distinct ports sharing one Postgres database (`CLAWQL_STATE_DATABASE_URL`) and
 * asserts:
 *   1. Alternating authenticated `/health` requests across Gateway A and Gateway B
 *      succeed with one shared API key store, and revoking the key immediately blocks
 *      BOTH gateways.
 *   2. Both gateways emit T31 Prometheus launch metrics on `GET /metrics`.
 *   3. EVT-06 once-only event processing across two replicas: delivering the same
 *      Stripe webhook event ID (`evt_t31_evt06_once`) on Replica A and replaying it
 *      on Replica B deduplicates via Postgres `clawql_state` with zero double-processing.
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */

import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createIssuedApiKeyStore } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { processStripeWebhookEvent } from "clawql-payments/stripe";
import { Effect } from "effect";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { createMcpHttpApp } from "./mcp-http-server.js";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";

async function startGatewayServer(): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const app = await createMcpHttpApp({
    host: "127.0.0.1",
    skipSpecPreload: true,
    skipGraphqlAttach: true,
    skipMcpOAuth: true,
  });
  const server: Server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

describe.skipIf(!dbUrl)(
  "T31 Step 6 — Two HTTP gateways alternating requests + EVT-06 once-only",
  () => {
    const saved = new Map<string, string | undefined>();
    const envKeys = [
      "CLAWQL_HOME",
      "CLAWQL_STATE_HOME",
      "CLAWQL_AUTH_MODE",
      "CLAWQL_MANAGED_MULTI_TENANT",
      "CLAWQL_STATE_DATABASE_URL",
      "CLAWQL_STATE_SYSTEM_DATABASE_URL",
      "CLAWQL_AUTH_API_KEY_STORE_PATH",
      "CLAWQL_API_KEYS_PATH",
      "CLAWQL_API_KEY",
      "CLAWQL_ENABLE_HTTP_METRICS",
      "CLAWQL_METRICS_TOKEN",
      "CLAWQL_HTTP_SKIP_GRAPHQL",
    ] as const;

    let tempDirs: string[] = [];

    beforeAll(async () => {
      await acquireStatePostgresTestLock();
    }, 90_000);

    afterAll(async () => {
      await releaseStatePostgresTestLock();
    });

    afterEach(async () => {
      resetClawqlGatewayAuthForTests();
      await resetStatePostgresPoolForTests();
      for (const key of envKeys) {
        const prev = saved.get(key);
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      saved.clear();
      for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
      }
      tempDirs = [];
    });

    it("alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only", async () => {
      for (const key of envKeys) saved.set(key, process.env[key]);
      const homeA = await mkdtemp(join(tmpdir(), "clawql-two-gw-a-"));
      const homeB = await mkdtemp(join(tmpdir(), "clawql-two-gw-b-"));
      tempDirs.push(homeA, homeB);

      const clusterKey = `two-gw-cluster-${Date.now()}`;
      process.env.CLAWQL_HOME = homeA;
      process.env.CLAWQL_STATE_HOME = clusterKey;
      process.env.CLAWQL_AUTH_MODE = "apiKey";
      process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
      process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl;
      process.env.CLAWQL_ENABLE_HTTP_METRICS = "1";
      delete process.env.CLAWQL_METRICS_TOKEN;
      process.env.CLAWQL_HTTP_SKIP_GRAPHQL = "1";
      delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
      delete process.env.CLAWQL_API_KEYS_PATH;
      delete process.env.CLAWQL_API_KEY;

      await resetStatePostgresPoolForTests();
      await truncateStateTableForTests();
      resetClawqlGatewayAuthForTests();

      // Issue an org API key into Postgres-backed store and remove local folder
      const orgId = "org_two_gw";
      const keyPath = join(homeA, "orgs", orgId, "Auth", "api-keys.json");
      await mkdir(join(homeA, "orgs", orgId, "Auth"), { recursive: true });
      const store = createIssuedApiKeyStore({ path: keyPath });
      const issued = await Effect.runPromise(
        store.issue({
          subjectId: "user_two_gw",
          orgId,
          role: "operator",
          scope: ["execute", "search", "memory"],
        })
      );
      await rm(join(homeA, "orgs"), { recursive: true, force: true });

      const [gatewayA, gatewayB] = await Promise.all([startGatewayServer(), startGatewayServer()]);
      try {
        // Alternate 6 requests between Gateway A and Gateway B
        const urls = [gatewayA.baseUrl, gatewayB.baseUrl];
        for (let i = 0; i < 6; i += 1) {
          const base = urls[i % 2]!;
          const health = await fetch(`${base}/health`, {
            headers: { Authorization: `Bearer ${issued.secret}` },
          });
          expect(health.status).toBe(200);
          const body = (await health.json()) as { status?: string };
          expect(body.status).toBe("ok");
        }

        // Hosted mode MUST fail closed (503) when CLAWQL_METRICS_TOKEN is unset,
        // refuse unauthenticated scrapes (401) when set, and serve Prometheus text with Bearer token.
        const unconfiguredMetrics = await fetch(`${gatewayA.baseUrl}/metrics`);
        expect(unconfiguredMetrics.status).toBe(503);

        process.env.CLAWQL_METRICS_TOKEN = "metrics_secret_two_gw_token";
        const unauthMetrics = await fetch(`${gatewayA.baseUrl}/metrics`);
        expect(unauthMetrics.status).toBe(401);

        // Verify gateway cross-org refusal increments clawql_cross_org_refusals_total{surface="gateway"}
        const crossOrgGw = await fetch(`${gatewayA.baseUrl}/health`, {
          headers: {
            Authorization: `Bearer ${issued.secret}`,
            "x-clawql-org-id": "org_foreign_attacker",
          },
        });
        expect(crossOrgGw.status).toBe(403);

        // Verify both gateways expose T31 Prometheus metrics when authenticated
        const [metricsA, metricsB] = await Promise.all([
          fetch(`${gatewayA.baseUrl}/metrics`, {
            headers: { Authorization: "Bearer metrics_secret_two_gw_token" },
          }).then((r) => {
            expect(r.status).toBe(200);
            return r.text();
          }),
          fetch(`${gatewayB.baseUrl}/metrics`, {
            headers: { Authorization: "Bearer metrics_secret_two_gw_token" },
          }).then((r) => {
            expect(r.status).toBe(200);
            return r.text();
          }),
        ]);
        expect(metricsA).toContain("clawql_http_requests_total");
        expect(metricsB).toContain("clawql_http_requests_total");
        expect(metricsA).toContain('clawql_cross_org_refusals_total{surface="gateway"} 1');

        // Revoke the key -> BOTH Gateway A and Gateway B refuse immediately
        await Effect.runPromise(store.revoke(issued.record.id));
        const [afterA, afterB] = await Promise.all([
          fetch(`${gatewayA.baseUrl}/health`, {
            headers: { Authorization: `Bearer ${issued.secret}` },
          }),
          fetch(`${gatewayB.baseUrl}/health`, {
            headers: { Authorization: `Bearer ${issued.secret}` },
          }),
        ]);
        expect(afterA.status).toBe(401);
        expect(afterB.status).toBe(401);

        // EVT-06 once-only processing across separate disk homes sharing Postgres state
        const envA: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: homeA };
        const envB: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: homeB };
        const eventId = "evt_t31_evt06_once";
        const syntheticEvent = {
          id: eventId,
          type: "invoice.paid",
          created: Math.floor(Date.now() / 1000),
          data: {
            object: {
              id: "in_t31_evt06",
              amount_paid: 5000,
              billing_reason: "subscription_cycle",
              metadata: { clawql_org_id: orgId },
            },
          },
        } as unknown as Stripe.Event;

        const first = await processStripeWebhookEvent(syntheticEvent, {
          tenantId: orgId,
          env: envA,
        });
        expect(first).toEqual({ handled: true, eventType: "invoice.paid", eventId });

        const storedOnB = await readJsonObjectFile(
          join(homeB, "Payments", "stripe-webhook-events.json"),
          envB
        );
        const idsBefore = Array.isArray(storedOnB?.processedEventIds)
          ? (storedOnB.processedEventIds as string[])
          : [];
        expect(idsBefore.filter((id) => id === eventId)).toHaveLength(1);

        // Replaying the exact same event on Replica B is deduplicated once-only
        const replay = await processStripeWebhookEvent(syntheticEvent, {
          tenantId: orgId,
          env: envB,
        });
        expect(replay).toEqual({ handled: true, eventType: "invoice.paid", eventId });

        const storedAfterReplay = await readJsonObjectFile(
          join(homeA, "Payments", "stripe-webhook-events.json"),
          envA
        );
        const idsAfter = Array.isArray(storedAfterReplay?.processedEventIds)
          ? (storedAfterReplay.processedEventIds as string[])
          : [];
        expect(idsAfter.filter((id) => id === eventId)).toHaveLength(1);
      } finally {
        await Promise.all([gatewayA.close(), gatewayB.close()]);
      }
    }, 60_000);
  }
);

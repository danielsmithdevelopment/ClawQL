/**
 * HTTP surface tests for Gap A gateway registry routes.
 */

import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachGatewayRegistryRoutes } from "./http.js";
import { GatewayRegistryService, gatewayRegistryLiveLayer } from "./gateway-registry-service.js";

type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
};

type Handler = (
  req: {
    headers: Record<string, string | string[] | undefined>;
    params: Record<string, string>;
    query: Record<string, unknown>;
    body?: Record<string, unknown>;
  },
  res: Res
) => void | Promise<void>;

function miniApp() {
  const gets = new Map<string, Handler>();
  const posts = new Map<string, Handler>();
  return {
    get: (path: string, handler: Handler) => {
      gets.set(path, handler);
    },
    post: (path: string, handler: Handler) => {
      posts.set(path, handler);
    },
    _gets: gets,
    _posts: posts,
  };
}

describe("attachGatewayRegistryRoutes", () => {
  it("lists mesh peers with bearer token", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-http-"));
    const token = "test-registry-token";
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_NETWORK_REGISTRY_TOKEN: token,
    } as NodeJS.ProcessEnv;

    await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* GatewayRegistryService;
        yield* reg.registerGateway({
          gatewayId: "gw-east",
          orgId: "acme",
          kind: "regional",
          meshIdentity: "us-east-1",
        });
      }).pipe(Effect.provide(gatewayRegistryLiveLayer(home)))
    );

    const app = miniApp();
    attachGatewayRegistryRoutes(app, { env, home, basePath: "/network" });

    const handler = app._gets.get("/network/orgs/:orgId/gateways");
    expect(handler).toBeTruthy();

    let statusCode = 0;
    let body: unknown;
    const res: Res = {
      status(code) {
        statusCode = code;
        return res;
      },
      json(b) {
        statusCode = statusCode || 200;
        body = b;
      },
    };
    await handler!(
      {
        headers: { authorization: `Bearer ${token}` },
        params: { orgId: "acme" },
        query: {},
      },
      res
    );

    expect(statusCode).toBe(200);
    expect(body).toMatchObject({
      orgId: "acme",
      gateways: [{ gatewayId: "gw-east", meshIdentity: "us-east-1" }],
    });

    await rm(home, { recursive: true, force: true });
  });

  it("rejects unauthorized list", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-http-unauth-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_NETWORK_REGISTRY_TOKEN: "secret",
    } as NodeJS.ProcessEnv;
    const app = miniApp();
    attachGatewayRegistryRoutes(app, { env, home });

    const handler = app._gets.get("/network/orgs/:orgId/gateways")!;
    let statusCode = 0;
    const res: Res = {
      status(code) {
        statusCode = code;
        return res;
      },
      json() {},
    };
    await handler({ headers: {}, params: { orgId: "acme" }, query: {} }, res);
    expect(statusCode).toBe(401);
    await rm(home, { recursive: true, force: true });
  });
});

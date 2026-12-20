import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import express from "express";
import { createInferenceHttpApp } from "./server.js";
import {
  createInferenceCorsMiddleware,
  InferenceCorsOriginError,
  parseInferenceCorsOrigin,
  resolveInferenceCorsOrigin,
} from "./cors.js";

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function httpHeaders(
  url: string,
  init?: { method?: string; headers?: Record<string, string> }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: init?.method ?? "GET",
        headers: init?.headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function withApp(
  env: NodeJS.ProcessEnv,
  run: (base: string) => Promise<void>
): Promise<void> {
  const app = createInferenceHttpApp({ env, store: null });
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected bound TCP port");
  }
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeHttpServer(server);
  }
}

describe("inference CORS origin resolution", () => {
  it("returns undefined when no origin is configured", () => {
    expect(resolveInferenceCorsOrigin({})).toBeUndefined();
  });

  it("prefers CLAWQL_INFERENCE_CORS_ORIGIN over CLAWQL_PUBLIC_APP_ORIGIN", () => {
    expect(
      resolveInferenceCorsOrigin({
        CLAWQL_INFERENCE_CORS_ORIGIN: "https://app.example.test",
        CLAWQL_PUBLIC_APP_ORIGIN: "https://other.example.test",
      })
    ).toBe("https://app.example.test");
  });

  it("falls back to CLAWQL_PUBLIC_APP_ORIGIN", () => {
    expect(
      resolveInferenceCorsOrigin({
        CLAWQL_PUBLIC_APP_ORIGIN: "https://console.example.test/",
      })
    ).toBe("https://console.example.test");
  });

  it("refuses wildcard origins", () => {
    expect(() => parseInferenceCorsOrigin("*")).toThrow(InferenceCorsOriginError);
    expect(() => parseInferenceCorsOrigin("*")).toThrow(/\*/);
    expect(() => resolveInferenceCorsOrigin({ CLAWQL_INFERENCE_CORS_ORIGIN: "*" })).toThrow(
      InferenceCorsOriginError
    );
    expect(() => resolveInferenceCorsOrigin({ CLAWQL_PUBLIC_APP_ORIGIN: "*" })).toThrow(
      /Access-Control-Allow-Origin: \*/
    );
  });

  it("refuses origins that include a path", () => {
    expect(() => parseInferenceCorsOrigin("https://app.example.test/ui")).toThrow(
      InferenceCorsOriginError
    );
  });
});

describe("inference CORS HTTP", () => {
  it("omits CORS headers when no origin is configured", async () => {
    await withApp({}, async (base) => {
      const res = await httpHeaders(`${base}/healthz`, {
        headers: { Origin: "https://app.example.test" },
      });
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
  });

  it("echoes only the configured origin and never *", async () => {
    const origin = "https://app.example.test";
    await withApp({ CLAWQL_INFERENCE_CORS_ORIGIN: origin }, async (base) => {
      const allowed = await httpHeaders(`${base}/healthz`, {
        headers: { Origin: origin },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.headers["access-control-allow-origin"]).toBe(origin);
      expect(allowed.headers["access-control-allow-origin"]).not.toBe("*");
      expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

      const mismatched = await httpHeaders(`${base}/healthz`, {
        headers: { Origin: "https://evil.example.test" },
      });
      expect(mismatched.headers["access-control-allow-origin"]).toBeUndefined();
      expect(mismatched.headers["access-control-allow-origin"]).not.toBe("*");
    });
  });

  it("handles OPTIONS preflight for the pinned origin", async () => {
    const origin = "https://app.example.test";
    await withApp({ CLAWQL_INFERENCE_CORS_ORIGIN: origin }, async (base) => {
      const preflight = await httpHeaders(`${base}/v1/chat/completions`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
      expect(preflight.headers["access-control-allow-methods"]).toMatch(/POST/);
      expect(preflight.headers["access-control-allow-headers"]).toMatch(/Authorization/i);

      const denied = await httpHeaders(`${base}/v1/chat/completions`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://evil.example.test",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(denied.status).toBe(403);
      expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    });
  });

  it("refuses middleware construction when origin is *", () => {
    expect(() =>
      createInferenceCorsMiddleware({ env: { CLAWQL_INFERENCE_CORS_ORIGIN: "*" } })
    ).toThrow(InferenceCorsOriginError);
  });

  it("does not emit * even if a request asks for it", async () => {
    const app = express();
    app.use(
      createInferenceCorsMiddleware({
        env: { CLAWQL_INFERENCE_CORS_ORIGIN: "https://app.example.test" },
      })
    );
    app.get("/healthz", (_req, res) => {
      res.json({ ok: true });
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected bound TCP port");
    }
    try {
      const res = await httpHeaders(`http://127.0.0.1:${address.port}/healthz`, {
        headers: { Origin: "*" },
      });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-origin"]).not.toBe("*");
    } finally {
      await closeHttpServer(server);
    }
  });
});

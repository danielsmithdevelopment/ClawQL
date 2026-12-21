import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { createInferenceHttpApp } from "./server.js";
import {
  assertInferenceTlsConfig,
  InferenceTlsConfigError,
  loadInferenceTlsMaterial,
  resolveInferenceTlsConfig,
} from "./tls.js";

describe("inference TLS config", () => {
  it("defaults to HTTP when neither cert nor key is set", () => {
    expect(resolveInferenceTlsConfig({})).toEqual({ enabled: false });
    expect(() => assertInferenceTlsConfig({})).not.toThrow();
  });

  it("enables HTTPS when both cert and key paths are set", () => {
    const cfg = resolveInferenceTlsConfig({
      CLAWQL_INFERENCE_TLS_CERT: "/tmp/inference.crt",
      CLAWQL_INFERENCE_TLS_KEY: "/tmp/inference.key",
    });
    expect(cfg).toEqual({
      enabled: true,
      certPath: "/tmp/inference.crt",
      keyPath: "/tmp/inference.key",
    });
  });

  it("refuses startup with a named error when only the cert path is set", () => {
    expect(() =>
      resolveInferenceTlsConfig({ CLAWQL_INFERENCE_TLS_CERT: "/tmp/inference.crt" })
    ).toThrow(InferenceTlsConfigError);
    try {
      assertInferenceTlsConfig({ CLAWQL_INFERENCE_TLS_CERT: "/tmp/inference.crt" });
      throw new Error("expected TLS assert to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(InferenceTlsConfigError);
      expect((err as Error).name).toBe("InferenceTlsConfigError");
      expect((err as Error).message).toMatch(/CLAWQL_INFERENCE_TLS_KEY/);
    }
  });

  it("refuses startup with a named error when only the key path is set", () => {
    expect(() =>
      resolveInferenceTlsConfig({ CLAWQL_INFERENCE_TLS_KEY: "/tmp/inference.key" })
    ).toThrow(InferenceTlsConfigError);
    try {
      assertInferenceTlsConfig({ CLAWQL_INFERENCE_TLS_KEY: "/tmp/inference.key" });
      throw new Error("expected TLS assert to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(InferenceTlsConfigError);
      expect((err as Error).name).toBe("InferenceTlsConfigError");
      expect((err as Error).message).toMatch(/CLAWQL_INFERENCE_TLS_CERT/);
    }
  });

  it("loads generated cert material and serves HTTPS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-inf-tls-"));
    const certPath = join(dir, "cert.pem");
    const keyPath = join(dir, "key.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" }
    );

    try {
      const cfg = resolveInferenceTlsConfig({
        CLAWQL_INFERENCE_TLS_CERT: certPath,
        CLAWQL_INFERENCE_TLS_KEY: keyPath,
      });
      expect(cfg.enabled).toBe(true);
      if (!cfg.enabled) throw new Error("expected TLS enabled");
      const material = await loadInferenceTlsMaterial(cfg);
      expect(material.cert.toString("utf8")).toMatch(/BEGIN CERTIFICATE/);
      expect(material.key.toString("utf8")).toMatch(/BEGIN /);

      const app = createInferenceHttpApp({ env: {}, store: null });
      const server = createHttpsServer({ cert: material.cert, key: material.key }, app);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected bound TCP port");
      }

      const body = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/healthz",
            method: "GET",
            ca: material.cert,
            servername: "localhost",
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => {
              data += chunk;
            });
            res.on("end", () => resolve(data));
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(JSON.parse(body)).toEqual({ status: "ok", service: "clawql-inference" });
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

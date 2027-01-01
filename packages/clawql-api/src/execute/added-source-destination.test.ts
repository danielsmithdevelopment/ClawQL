import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalogSqliteSlim, writeCatalogSqlite } from "../catalog/catalog-sqlite.js";
import { loadSpec, resetSpecCache } from "../spec/spec-loader.js";
import type { CustomSourceEntry } from "../spec/custom-sources-types.js";
import { loadOperationsForCustomSourceEntry } from "../spec/custom-sources-merge.js";
import { executeClawqlOperation } from "./execute-core.js";

type Received = {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
};
type Service = { readonly server: Server; readonly url: string; readonly received: Received[] };

const services: Service[] = [];
let home: string;

/** Every token a gateway could hold. None of them may reach a service it was not made for. */
const TOKENS = {
  CLAWQL_GITHUB_TOKEN: "tok-github",
  CLAWQL_GOOGLE_ACCESS_TOKEN: "tok-google",
  CLAWQL_CLOUDFLARE_API_TOKEN: "tok-cloudflare",
  LINEAR_API_KEY: "tok-linear",
  AWS_ACCESS_KEY_ID: "tok-aws-id",
  AWS_SECRET_ACCESS_KEY: "tok-aws-secret",
  CLAWQL_HTTP_HEADERS: JSON.stringify({ "X-Global": "tok-global" }),
};

async function startService(): Promise<Service> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ url: req.url ?? "", headers: req.headers, body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { ping: "ok" }, ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const service = { server, url, received };
  services.push(service);
  return service;
}

function openapi(server: string | undefined, operationId: string): string {
  return JSON.stringify({
    openapi: "3.0.0",
    info: { title: operationId, version: "1" },
    ...(server === undefined ? {} : { servers: [{ url: server }] }),
    paths: {
      [`/${operationId}`]: { get: { operationId, responses: { "200": { description: "ok" } } } },
    },
  });
}

/** Several listed files are named after the folder that each one is in. */
async function writeListedSpec(label: string, body: string): Promise<string> {
  await mkdir(join(home, "listed", label), { recursive: true });
  return writeSpec(`listed/${label}/openapi.json`, body);
}

async function writeSpec(name: string, body: string): Promise<string> {
  const path = join(home, name);
  await writeFile(path, body);
  return path;
}

async function addSources(
  sources: { entry: Partial<CustomSourceEntry> & { id: string }; body: string; file?: string }[]
): Promise<void> {
  const entries: CustomSourceEntry[] = [];
  for (const { entry, body, file = "openapi.json" } of sources) {
    await mkdir(join(home, "sources", entry.id), { recursive: true });
    await writeFile(join(home, "sources", entry.id, file), body);
    entries.push({
      name: entry.id,
      kind: "openapi",
      addedAt: "2026-01-01T00:00:00Z",
      cachePath: `sources/${entry.id}/${file}`,
      ...entry,
    });
  }
  await writeFile(join(home, "sources.json"), JSON.stringify({ version: 1, sources: entries }));
}

async function run(operationId: string): Promise<Record<string, unknown>> {
  const content = await executeClawqlOperation({ operationId, args: {} });
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

const sentTokens = (service: Service): string[] =>
  service.received.flatMap((r) => JSON.stringify(r.headers).match(/tok-[a-z-]+/g) ?? []);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "clawql-added-source-"));
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_CATALOG_SQLITE", "0");
  for (const name of [
    "CLAWQL_PROVIDER",
    "CLAWQL_API_BASE_URL",
    "CLAWQL_PROVIDER_AUTH_JSON",
    "CLAWQL_SPEC_PATH",
    "CLAWQL_SPEC_PATHS",
    "CLAWQL_GRAPHQL_SOURCES",
  ]) {
    vi.stubEnv(name, "");
  }
  for (const [name, value] of Object.entries(TOKENS)) vi.stubEnv(name, value);
  resetSpecCache();
});

afterEach(async () => {
  resetSpecCache();
  vi.unstubAllEnvs();
  await Promise.all(
    services.splice(0).map(({ server }) => new Promise((resolve) => server.close(resolve)))
  );
  await rm(home, { recursive: true, force: true });
});

describe("where a call goes when sources were added to several providers", () => {
  it("sends each call to its own address with its own credentials only", async () => {
    const cloudflare = await startService();
    const github = await startService();
    const crm = await startService();
    const billing = await startService();
    vi.stubEnv(
      "CLAWQL_SPEC_PATHS",
      [
        await writeListedSpec("cloudflare", openapi(cloudflare.url, "zones")),
        await writeListedSpec("github", openapi(github.url, "repos")),
      ].join(",")
    );
    vi.stubEnv(
      "CLAWQL_PROVIDER_AUTH_JSON",
      JSON.stringify({ crm: "Bearer tok-crm", google: "Bearer tok-google-map" })
    );
    await addSources([
      { entry: { id: "crm" }, body: openapi(`${crm.url}/api`, "customers") },
      { entry: { id: "billing-v2" }, body: openapi(billing.url, "invoices") },
    ]);

    for (const id of ["zones", "repos", "crm::customers", "billing-v2::invoices"]) {
      expect(await run(id)).not.toHaveProperty("error");
    }

    const paths = (s: Service) => s.received.map((r) => r.url);
    expect(paths(cloudflare)).toEqual(["/zones"]);
    expect(paths(github)).toEqual(["/repos"]);
    expect(paths(crm)).toEqual(["/api/customers"]);
    expect(paths(billing)).toEqual(["/invoices"]);
    expect(sentTokens(cloudflare).sort()).toEqual(["tok-cloudflare", "tok-global"]);
    expect(sentTokens(github).sort()).toEqual(["tok-github", "tok-global"]);
    expect(sentTokens(crm)).toEqual(["tok-crm"]);
    expect(sentTokens(billing)).toEqual([]);
  });

  it("keeps the right address when one provider is loaded and one added document is broken", async () => {
    const only = await startService();
    const crm = await startService();
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(only.url, "things")));
    await addSources([
      { entry: { id: "broken" }, body: "{ not json" },
      { entry: { id: "crm" }, body: openapi(crm.url, "customers") },
    ]);

    expect(await run("things")).toEqual(expect.objectContaining({ ok: true }));
    expect(await run("crm::customers")).toEqual(expect.objectContaining({ ok: true }));

    expect(only.received.map((r) => r.url)).toEqual(["/things"]);
    expect(crm.received.map((r) => r.url)).toEqual(["/customers"]);
  });

  it("ignores an address that was set for the providers", async () => {
    const provider = await startService();
    const crm = await startService();
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
    vi.stubEnv("CLAWQL_API_BASE_URL", provider.url);
    vi.stubEnv("PAPERLESS_BASE_URL", provider.url);
    await addSources([
      { entry: { id: "crm" }, body: openapi(crm.url, "customers") },
      { entry: { id: "paperless" }, body: openapi(crm.url, "documents") },
    ]);

    await run("crm::customers");
    await run("paperless::documents");

    expect(provider.received).toEqual([]);
    expect(crm.received.map((r) => r.url)).toEqual(["/customers", "/documents"]);
  });

  it.each([
    ["no address", undefined],
    ["a path only", "/api"],
    ["an unfilled address", "https://{tenant}.example.com"],
  ])("sends nothing when the added document has %s", async (_name, server) => {
    const provider = await startService();
    vi.stubEnv("CLAWQL_API_BASE_URL", provider.url);
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
    await addSources([{ entry: { id: "crm" }, body: openapi(server, "customers") }]);

    expect((await run("crm::customers")).error).toMatch(/has no full server address/);
    expect(provider.received).toEqual([]);
  });

  it("reads a path-only address relative to where the document came from", async () => {
    const crm = await startService();
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(crm.url, "things")));
    await addSources([
      { entry: { id: "crm", url: `${crm.url}/openapi.json` }, body: openapi("/api", "customers") },
    ]);

    await run("crm::customers");

    expect(crm.received.map((r) => r.url)).toEqual(["/api/customers"]);
  });
});

describe("credentials of an added source", () => {
  it.each(["github", "linear", "compute-v1", "ec2-2016-11-15", "orders-2024-01-01", "ledger-v3"])(
    'gives a source named "%s" no provider token',
    async (id) => {
      const provider = await startService();
      const own = await startService();
      vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
      await addSources([{ entry: { id }, body: openapi(own.url, "items") }]);

      expect(await run(`${id}::items`)).toEqual(expect.objectContaining({ ok: true }));

      expect(own.received).toHaveLength(1);
      expect(sentTokens(own)).toEqual([]);
      expect(own.received[0]!.headers.authorization).toBeUndefined();
      expect(provider.received).toEqual([]);
    }
  );

  it("refuses when a plain key could be the provider's, and accepts the exact key", async () => {
    const own = await startService();
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(own.url, "things")));
    vi.stubEnv("CLAWQL_PROVIDER_AUTH_JSON", JSON.stringify({ github: "Bearer tok-map" }));
    await addSources([{ entry: { id: "github" }, body: openapi(own.url, "items") }]);

    expect((await run("github::items")).error).toMatch(/unclear whose credentials/);
    expect(own.received).toEqual([]);

    vi.stubEnv(
      "CLAWQL_PROVIDER_AUTH_JSON",
      JSON.stringify({ github: "Bearer tok-map", "source:github": "Bearer tok-own" })
    );
    await run("github::items");
    expect(sentTokens(own)).toEqual(["tok-own"]);
  });

  it("gives a listed file that only looks like a Google API no Google token", async () => {
    const first = await startService();
    const billing = await startService();
    vi.stubEnv(
      "CLAWQL_SPEC_PATHS",
      [
        await writeListedSpec("first", openapi(first.url, "things")),
        await writeListedSpec("billing-v2", openapi(billing.url, "invoices")),
      ].join(",")
    );

    await run("invoices");

    expect(billing.received).toHaveLength(1);
    expect(sentTokens(billing)).toEqual(["tok-global"]);
  });
});

describe("added GraphQL and gRPC sources", () => {
  const SDL = "type Query { ping: String }";

  it("does not replace a provider that has the same name or use its key", async () => {
    const provider = await startService();
    const own = await startService();
    const schemaPath = await writeSpec("linear.graphql", SDL);
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
    vi.stubEnv(
      "CLAWQL_GRAPHQL_SOURCES",
      JSON.stringify([{ name: "linear", endpoint: `${provider.url}/graphql`, schemaPath }])
    );
    await addSources([
      {
        entry: { id: "linear", kind: "graphql", graphqlEndpoint: `${own.url}/graphql` },
        body: SDL,
        file: "schema.graphql",
      },
    ]);
    const { operations } = await loadSpec();
    const native = operations.filter((op) => op.protocolKind === "graphql");
    const added = native.find((op) => op.customSource)!;
    const builtIn = native.find((op) => !op.customSource)!;

    await run(added.id);
    expect(provider.received).toEqual([]);
    expect(own.received).toHaveLength(1);
    expect(sentTokens(own)).toEqual([]);

    await run(builtIn.id);
    expect(own.received).toHaveLength(1);
    expect(sentTokens(provider).sort()).toEqual(["tok-global", "tok-linear"]);
  });

  it("sends no provider token when it reads the schema of a proposed source", async () => {
    const own = await startService();

    await loadOperationsForCustomSourceEntry(
      {
        id: "linear",
        name: "linear",
        kind: "graphql",
        addedAt: "2026-01-01T00:00:00Z",
        graphqlEndpoint: `${own.url}/graphql`,
      },
      home
    );

    expect(own.received.length).toBeGreaterThan(0);
    expect(sentTokens(own)).toEqual([]);
  });

  /** Answers every request with a redirect to `target`. */
  async function startRedirect(status: number, target: string): Promise<Service> {
    const received: Received[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        received.push({ url: req.url ?? "", headers: req.headers, body: "" });
        res.writeHead(status, { location: target }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const service = { server, url, received };
    services.push(service);
    return service;
  }

  describe.each([301, 302, 303, 307, 308])("when an added GraphQL source answers %i", (status) => {
    const source = (endpoint: string) => ({
      id: "crm",
      name: "crm",
      kind: "graphql" as const,
      graphqlEndpoint: endpoint,
    });
    beforeEach(() => {
      const secret = { "source:crm": { "X-Api-Key": "tok-crm" } };
      vi.stubEnv("CLAWQL_PROVIDER_AUTH_JSON", JSON.stringify(secret));
      // Other tests read outside data in this session, which blocks later writes.
      vi.stubEnv("CLAWQL_ENABLE_SESSION_IFC", "0");
    });

    it("sends nothing to the other host", async () => {
      const other = await startService();
      const own = await startRedirect(status, `${other.url}/graphql`);
      vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(own.url, "things")));
      await addSources([
        {
          entry: source(`${own.url}/graphql`),
          body: "type Query { ping: String } type Mutation { pay: String }",
          file: "schema.graphql",
        },
      ]);
      const { operations } = await loadSpec();
      const added = operations.filter((op) => op.customSource);
      const idOf = (type: string) =>
        added.find((op) => op.nativeGraphQL?.operationType === type)!.id;

      expect((await run(idOf("query"))).error).toMatch(/redirect .* is not followed/);
      expect(JSON.stringify(await run(idOf("mutation")))).toContain("outcome_unknown");

      expect(sentTokens(own)).toEqual(["tok-crm", "tok-crm"]);
      expect(other.received).toEqual([]);
    });

    it("sends nothing to the other host when its schema is read", async () => {
      const other = await startService();
      const own = await startRedirect(status, `${other.url}/graphql`);

      const operations = await loadOperationsForCustomSourceEntry(
        { ...source(`${own.url}/graphql`), addedAt: "2026-01-01T00:00:00Z" },
        home
      );

      expect(operations).toEqual([]);
      expect(sentTokens(own)).toEqual(["tok-crm"]);
      expect(other.received).toEqual([]);
    });
  });

  it("sends an added gRPC source no provider token", async () => {
    const proto = `syntax = "proto3"; package shop;
      message Empty {} message Reply { string text = 1; }
      service Orders { rpc List (Empty) returns (Reply); }`;
    const protoPath = await writeSpec("orders.proto", proto);
    const definition = grpc.loadPackageDefinition(await protoLoader.load(protoPath)) as never as {
      shop: { Orders: grpc.ServiceClientConstructor };
    };
    const seen: Record<string, unknown>[] = [];
    const server = new grpc.Server();
    server.addService(definition.shop.Orders.service, {
      List: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        seen.push(call.metadata.getMap());
        done(null, { text: "ok" });
      },
    });
    const port = await new Promise<number>((resolve, reject) =>
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
        error ? reject(error) : resolve(bound)
      )
    );
    const { registerGrpcClient } = await import("../spec/native-protocol-registry.js");
    const { executeNativeGrpc } = await import("./native-grpc.js");
    try {
      await addSources([
        {
          entry: { id: "github", kind: "grpc", grpcEndpoint: `127.0.0.1:${port}`, protoPath },
          body: proto,
          file: "service.proto",
        },
      ]);
      vi.stubEnv(
        "CLAWQL_SPEC_PATH",
        await writeSpec("only.json", openapi("http://127.0.0.1:1", "t"))
      );
      const { operations } = await loadSpec();
      const op = operations.find((candidate) => candidate.protocolKind === "grpc")!;
      expect(op.customSource).toBe(true);
      // Added gRPC sources always use TLS; the test service does not.
      registerGrpcClient(
        op.nativeGrpc!.clientKey,
        new definition.shop.Orders(`127.0.0.1:${port}`, grpc.credentials.createInsecure())
      );

      expect(await executeNativeGrpc(op, {})).toEqual(expect.objectContaining({ ok: true }));
      expect(seen).toHaveLength(1);
      expect(JSON.stringify(seen)).not.toContain("tok-");
    } finally {
      server.forceShutdown();
    }
  });
});

describe("saved catalogs", () => {
  it("refuses an added operation from an older catalog that did not record its document", async () => {
    const provider = await startService();
    const path = join(home, "catalog.sqlite");
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
    const { operations, openapi: document } = await loadSpec();
    writeCatalogSqlite(path, {
      operations: [
        operations[0]!,
        { ...operations[0]!, specIndex: undefined, specLabel: "crm", id: "crm::customers" },
      ],
      openapis: [document, document],
      multi: true,
    });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    db.exec("UPDATE meta SET value = '1' WHERE key = 'version'");
    db.close();

    const content = await executeClawqlOperation({ operationId: "crm::customers", args: {} }, () =>
      Promise.resolve(loadCatalogSqliteSlim(path))
    );

    expect(content[0]!.text).toMatch(/unclear which service/);
    expect(provider.received).toEqual([]);
  });

  it("keeps the right address through a saved catalog", async () => {
    const provider = await startService();
    const crm = await startService();
    const path = join(home, "catalog.sqlite");
    vi.stubEnv("CLAWQL_SPEC_PATH", await writeSpec("only.json", openapi(provider.url, "things")));
    await addSources([{ entry: { id: "crm" }, body: openapi(crm.url, "customers") }]);
    const loaded = await loadSpec();
    writeCatalogSqlite(path, {
      operations: loaded.operations,
      openapis: loaded.openapis!,
      multi: loaded.multi,
    });

    for (const operationId of ["things", "crm::customers"]) {
      await executeClawqlOperation({ operationId, args: {} }, () =>
        Promise.resolve(loadCatalogSqliteSlim(path))
      );
    }

    expect(provider.received.map((r) => r.url)).toEqual(["/things"]);
    expect(crm.received.map((r) => r.url)).toEqual(["/customers"]);
  });
});

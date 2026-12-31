/**
 * gRPC calls on a busy hosted gateway. Requests wait for each other on the audit log, and one that
 * waited can go on in the context of the request before it. Each call must carry its own company's key.
 * One kind of source per test file, so each source name is loaded once.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { resetNativeProtocolRegistry, resetSpecCache } from "clawql-api";
import { getProcessWormService } from "clawql-audit";
import { setConnectionSecretsEnvLookup } from "clawql-auth/provider";
import { getMcpRequestContext, runWithMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureClawqlApi, resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { disposeProcessWormHost } from "../composition/process-worm-host.js";
import {
  handleClawqlExecuteToolInput,
  handleExecuteProgramToolInput,
  resetOptionalToolDepsForTests,
  wireOptionalToolDeps,
} from "./tools.js";

const COMPANY_A = "org_key_a";
const COMPANY_B = "org_key_b";
const GRPC_READ = "grpc__linear__probe_Probe_Who";

let home: string;
let stopServer: (() => Promise<void>) | undefined;

type Seen = { key: string | undefined; company: string };

const company = (i: number) => (i % 2 ? COMPANY_B : COMPANY_A);

const asCompany = <T>(org: string, run: () => Promise<T>): Promise<T> =>
  runWithMcpRequestContext({ sessionId: "session-1", tenantId: org, orgId: org }, run);

const textOf = (out: { content: readonly { text: string }[] }) => JSON.parse(out.content[0]!.text);

/** Requests wait for each other here, as they do when the audit log is in Postgres. */
const auditLogWithWaiting = () => {
  const log = getProcessWormService()!;
  const append = log.append.bind(log);
  vi.spyOn(log, "append").mockImplementation((...entry) =>
    Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1))).pipe(
      Effect.andThen(append(...entry))
    )
  );
};

async function startGrpc(): Promise<Seen[]> {
  const seen: Seen[] = [];
  const proto = join(home, "probe.proto");
  await writeFile(
    proto,
    `syntax = "proto3";
package probe;
service Probe {
  rpc Who (WhoRequest) returns (WhoReply) { option idempotency_level = NO_SIDE_EFFECTS; }
}
message WhoRequest { string company = 1; }
message WhoReply { string ok = 1; }
`
  );
  const loaded = protoLoader.loadSync(proto);
  const definition = grpc.loadPackageDefinition(loaded) as unknown as {
    probe: { Probe: { service: grpc.ServiceDefinition } };
  };
  const server = new grpc.Server();
  server.addService(definition.probe.Probe.service, {
    Who: (
      call: grpc.ServerUnaryCall<{ company: string }, { ok: string }>,
      callback: grpc.sendUnaryData<{ ok: string }>
    ) => {
      seen.push({
        key: call.metadata.get("authorization")[0] as string | undefined,
        company: call.request.company,
      });
      callback(null, { ok: "1" });
    },
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound)
    )
  );
  stopServer = () =>
    new Promise((resolve) => {
      server.tryShutdown(() => resolve());
    });
  vi.stubEnv("CLAWQL_GRAPHQL_SOURCES", "");
  vi.stubEnv(
    "CLAWQL_GRPC_SOURCES",
    JSON.stringify([
      { name: "linear", endpoint: `127.0.0.1:${port}`, protoPath: proto, insecure: true },
    ])
  );
  resetSpecCache();
  return seen;
}

/** Each company's call carries its own key, never the other company's. */
const wrongKeys = (seen: readonly Seen[]) =>
  seen.filter((call) => call.key !== `key-of-${call.company}`);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "hosted-company-context-grpc-"));
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_CATALOG_SQLITE", "0");
  vi.stubEnv("CLAWQL_MANAGED_MULTI_TENANT", "1");
  vi.stubEnv("CLAWQL_OPERATION_RISK_ENFORCE", "1");
  vi.stubEnv("CLAWQL_PENDING_STORE", "sqlite");
  vi.stubEnv("CLAWQL_WORM_ENABLED", "1");
  vi.stubEnv("CLAWQL_ENABLE_PROGRAMS", "1");
  resetOptionalToolDepsForTests();
  await ensureClawqlApi();
  await wireOptionalToolDeps();
  // What the gateway's lookup does: the key of the company in the request context.
  setConnectionSecretsEnvLookup((envKey) =>
    envKey.includes("LINEAR") ? `key-of-${getMcpRequestContext()?.tenantId}` : undefined
  );
  auditLogWithWaiting();
});

afterEach(async () => {
  setConnectionSecretsEnvLookup(undefined);
  vi.restoreAllMocks();
  await disposeProcessWormHost();
  resetOptionalToolDepsForTests();
  resetClawqlApiForTests();
  resetNativeProtocolRegistry();
  vi.unstubAllEnvs();
  await stopServer?.();
  stopServer = undefined;
  await rm(home, { recursive: true, force: true });
});

describe("a gRPC call on the hosted gateway", () => {
  it("sends each company's own key when two companies call at once", async () => {
    const seen = await startGrpc();

    const answers = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        asCompany(company(i), () =>
          handleClawqlExecuteToolInput({ operationId: GRPC_READ, args: { company: company(i) } })
        ).then(textOf)
      )
    );

    expect(answers.filter((answer) => answer.error ?? answer.ok === false)).toEqual([]);
    expect(seen).toHaveLength(60);
    expect(wrongKeys(seen)).toEqual([]);
  });

  it("sends each company's own key from a program", async () => {
    const seen = await startGrpc();
    const plan = (org: string) =>
      JSON.stringify({
        v: 1,
        mode: "sequential",
        calls: [{ id: "A", tool: "execute", operationId: GRPC_READ, args: { company: org } }],
      });

    const runs = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        asCompany(company(i), () =>
          handleExecuteProgramToolInput({ source: plan(company(i)) })
        ).then(textOf)
      )
    );

    expect(runs.filter((run) => run.ok !== true)).toEqual([]);
    expect(seen).toHaveLength(40);
    expect(wrongKeys(seen)).toEqual([]);
  });
});

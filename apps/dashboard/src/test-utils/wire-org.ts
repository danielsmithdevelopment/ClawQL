/**
 * Shared set-up for wire suites that need one or more real orgs with real members.
 * Sign-in goes through the loopback Supabase stub, so routes run their own auth checks.
 */
import { createHmac } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import {
  allStateRows,
  documentStoresContaining,
} from "../../../../scripts/testing/postgres-state/state-store.mjs";

export const WIRE_ORIGIN = "http://127.0.0.1:3040";

const JWT_SECRET = "wire-org-supabase-jwt-secret-0123456789";

/** Signed the way Supabase signs access tokens. Deleting an org or account verifies this. */
function signAccessToken(issuer: string, claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    iss: `${issuer}/auth/v1`,
    aud: "authenticated",
    role: "authenticated",
    iat: now,
    auth_time: now,
    exp: now + 3600,
    ...claims,
  })}`;
  return `${signed}.${createHmac("sha256", JWT_SECRET).update(signed).digest("base64url")}`;
}

export type WirePerson = {
  readonly token: string;
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly orgId: string;
};

export type WireWorld = {
  readonly home: string;
  readonly stub: SupabaseStub;
  readonly addPerson: (input: {
    readonly orgId: string;
    readonly userId: string;
    readonly name: string;
    /** Console role, for example `Org admin`, `Approver` or `Member`. */
    readonly role: string;
    readonly orgRole?: "billing_admin" | "manager" | "member";
  }) => Promise<WirePerson>;
  readonly close: () => Promise<void>;
};

/** Start a fresh home and sign-in stub. `close` puts every environment variable back. */
export async function startWireWorld(input: {
  readonly orgIds: readonly string[];
  readonly env?: Record<string, string | undefined>;
}): Promise<WireWorld> {
  const before = { ...process.env };
  const stub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-wire-org-");
  applyManagedEnv({
    home,
    stub,
    extra: {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: WIRE_ORIGIN,
      CLAWQL_PASSKEY_RP_ID: "localhost",
      CLAWQL_SUPABASE_URL: stub.baseUrl,
      CLAWQL_SUPABASE_ANON_KEY: stub.anonKey,
      CLAWQL_ENABLE_SUPABASE: "1",
      CLAWQL_SUPABASE_JWT_SECRET: JWT_SECRET,
      CLAWQL_SUPABASE_JWKS_URL: "",
      CLAWQL_CONNECTION_SECRETS_KEY: "c".repeat(64),
      ...input.env,
    },
  });
  await provisionInternalWireOrg(...input.orgIds);

  return {
    home,
    stub,
    addPerson: async (person) => {
      const email = `${person.userId}@wire.example`;
      const token = signAccessToken(stub.baseUrl, {
        sub: person.userId,
        email,
        jti: `${person.orgId}-${person.userId}`,
      });
      stub.users.set(token, {
        id: person.userId,
        email,
        app_metadata: { role: person.role, org_id: person.orgId, org_name: person.orgId },
        user_metadata: { full_name: person.name },
      });
      await ensureInternalWireMember({
        orgId: person.orgId,
        userId: person.userId,
        email,
        orgRole: person.orgRole ?? "member",
      });
      return { token, userId: person.userId, email, name: person.name, orgId: person.orgId };
    },
    close: async () => {
      await stub.close();
      for (const key of Object.keys(process.env)) {
        if (!(key in before)) delete process.env[key];
      }
      Object.assign(process.env, before);
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** A console request from a signed-in person. */
export function wireRequest(person: WirePerson, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${person.token}`);
  headers.set("host", "127.0.0.1:3040");
  headers.set("origin", WIRE_ORIGIN);
  return new Request(`${WIRE_ORIGIN}${path}`, { ...init, headers });
}

export function wireJson(
  person: WirePerson,
  path: string,
  body: unknown,
  method = "POST"
): Request {
  return wireRequest(person, path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Register a software passkey for a person, as the console does after enrolment. */
export async function enrollWirePasskey(
  person: WirePerson
): Promise<ReturnType<typeof createSoftAuthenticator>> {
  const soft = createSoftAuthenticator();
  await Effect.runPromise(
    enrollApproveCredentialEffect(
      {
        subjectId: person.userId,
        credentialId: soft.credentialId,
        publicKeyBase64Url: soft.publicKeyCoseBase64Url,
        counter: 0,
        canApprove: true,
        transports: ["internal"],
        orgId: person.orgId,
        label: `${person.name} passkey`,
      },
      process.env
    )
  );
  return soft;
}

export async function textPdf(pages: readonly string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    doc.addPage([612, 792]).drawText(text, { x: 48, y: 720, size: 12, font });
  }
  return new Uint8Array(await doc.save());
}

/** Every file under `dir`, with its bytes, for searching a store after a delete. */
export async function readTree(
  dir: string
): Promise<readonly { readonly path: string; readonly bytes: Buffer }[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        // A lock file can go between the listing and the read. Any other error is a failure.
        const bytes = await readFile(path).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === "ENOENT") return null;
          throw cause;
        });
        return bytes ? { path, bytes } : null;
      })
  );
  return files.filter((file) => file !== null);
}

/** Paths under `dir` whose name or bytes hold the text, including Postgres rows. */
export async function filesHolding(dir: string, text: string): Promise<string[]> {
  const files = await readTree(dir);
  const hits = files
    .filter((file) => file.path.includes(text) || file.bytes.includes(text))
    .map((file) => file.path);
  for (const row of await allStateRows()) {
    if (row.path.startsWith(dir) && (row.path.includes(text) || row.text.includes(text))) {
      hits.push(row.path);
    }
  }
  const home = process.env.CLAWQL_HOME ?? "";
  for (const rel of await documentStoresContaining(text)) {
    const path = join(home, rel);
    if (path.startsWith(dir)) hits.push(path);
  }
  return hits;
}

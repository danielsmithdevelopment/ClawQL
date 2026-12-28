/**
 * Shared set-up for wire suites that need one or more real orgs with real members.
 * Sign-in goes through the loopback Supabase stub, so routes run their own auth checks.
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";

export const WIRE_ORIGIN = "http://127.0.0.1:3040";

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
      CLAWQL_STATE_DATABASE_URL: undefined,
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
      const token = mintAccessTokenJwt({
        sub: person.userId,
        email,
        auth_time: Math.floor(Date.now() / 1000),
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
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return { path, bytes: await readFile(path) };
      })
  );
}

/** Paths under `dir` whose name or bytes hold the text. */
export async function filesHolding(dir: string, text: string): Promise<string[]> {
  const files = await readTree(dir);
  return files
    .filter((file) => file.path.includes(text) || file.bytes.includes(text))
    .map((file) => file.path);
}

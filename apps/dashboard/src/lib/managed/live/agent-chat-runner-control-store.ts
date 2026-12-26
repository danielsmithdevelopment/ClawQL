/**
 * Encrypted, single-read store for runner `control.result` responses (T42).
 *
 * Each result is stored in `Dashboard/agent-chat-control-results/<requestId>.json`
 * (Postgres-allowlisted so Server A can dispatch and Server B can receive).
 * Payloads and errors are encrypted with `encryptConnectionSecret` using
 * org + requestId AAD so plaintext file contents never enter JSON or Postgres.
 * Each result is atomically deleted once read via `takeJsonObjectFile`.
 */
import { isSafeControlRequestId } from "clawql-agents";
import {
  CONNECTION_SECRETS_ENC_PREFIX,
  agentSessionOrgAad,
  decryptConnectionSecret,
  encryptConnectionSecret,
  takeJsonObjectFile,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_CONTROL_RESULT_KIND = "agent-chat-control-result";

export type ControlResultRow = {
  readonly requestId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly at: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

type EncryptedControlResultEnvelope = {
  readonly version: 1;
  readonly kind: typeof AGENT_CHAT_CONTROL_RESULT_KIND;
  readonly requestId: string;
  readonly runnerId: string;
  readonly at: string;
  readonly encryptedResult: string;
};

type DecryptedControlResultSecret = {
  readonly runnerId: string;
  readonly sessionId: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

function controlResultAad(
  orgId: string | null | undefined,
  requestId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `agent-chat-control-result:${requestId}`,
  };
}

function assertSafeRequestId(requestId: string): string {
  const id = requestId.trim();
  if (!id || !isSafeControlRequestId(id)) {
    throw new Error(`Invalid control request id: ${id || "(empty)"}`);
  }
  return id;
}

const controlResultPathEffect = (input: {
  readonly orgId: string;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-control-results", `${requestId}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });

export const rememberRunnerControlResultEffect = (input: {
  readonly orgId: string;
  readonly row: ControlResultRow;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.row.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const runnerId = input.row.runnerId.trim();
    if (!runnerId) {
      return yield* Effect.fail(new Error("runnerId is required to store a control result."));
    }
    const path = yield* controlResultPathEffect({
      orgId: input.orgId,
      requestId,
      env,
    });
    const secretBody: DecryptedControlResultSecret = {
      runnerId,
      sessionId: input.row.sessionId,
      ok: input.row.ok,
      error: input.row.error,
      payloadJson: input.row.payloadJson,
    };
    const encryptedResult = yield* Effect.try({
      try: () =>
        encryptConnectionSecret(
          JSON.stringify(secretBody),
          env,
          controlResultAad(input.orgId, requestId)
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const record: EncryptedControlResultEnvelope = {
      version: 1,
      kind: AGENT_CHAT_CONTROL_RESULT_KIND,
      requestId,
      runnerId,
      at: input.row.at,
      encryptedResult,
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, record),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Atomically read, delete, and decrypt a single runner control result.
 * Returns `null` when absent or already consumed.
 */
export const takeRunnerControlResultEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ControlResultRow | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const path = yield* controlResultPathEffect({
      orgId: input.orgId,
      requestId,
      env,
    });
    const raw = yield* Effect.tryPromise({
      try: () => takeJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!raw) return null;
    if (
      raw.kind !== AGENT_CHAT_CONTROL_RESULT_KIND ||
      raw.requestId !== requestId ||
      typeof raw.encryptedResult !== "string" ||
      !raw.encryptedResult.startsWith(CONNECTION_SECRETS_ENC_PREFIX)
    ) {
      return yield* Effect.fail(new Error(`Corrupt control result row: ${requestId}`));
    }
    const decrypted = yield* Effect.try({
      try: () => {
        const plain = decryptConnectionSecret(
          raw.encryptedResult as string,
          env,
          controlResultAad(input.orgId, requestId)
        );
        const parsed = JSON.parse(plain) as Partial<DecryptedControlResultSecret>;
        if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean") {
          throw new Error(`Corrupt control result payload: ${requestId}`);
        }
        return parsed as DecryptedControlResultSecret;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (decrypted.runnerId !== input.runnerId.trim()) {
      return yield* Effect.fail(new Error("Control result runner does not match."));
    }
    return {
      requestId,
      runnerId: decrypted.runnerId,
      sessionId: decrypted.sessionId,
      at: typeof raw.at === "string" ? raw.at : new Date().toISOString(),
      ok: decrypted.ok,
      error: typeof decrypted.error === "string" ? decrypted.error : null,
      payloadJson: typeof decrypted.payloadJson === "string" ? decrypted.payloadJson : null,
    };
  });

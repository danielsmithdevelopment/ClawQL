/**
 * Per-tenant contacts book — save frequent payees (email / @username / phone / tenant).
 * Stored under Payments/contacts.json (mode 0600); never written to payment WORM.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import { Context, Data, Effect, Layer } from "effect";
import { resolvePaymentsDir } from "../config/paths.js";
import {
  CreditsDirectoryService,
  looksLikeEmail,
  looksLikeHandle,
  looksLikePhone,
  maskEmail,
  maskPhone,
  normalizeEmail,
  normalizeHandle,
  normalizePhone,
  type ResolvedRecipient,
} from "./directory.js";

export type ContactEntry = {
  readonly contactId: string;
  /** Raw payee string as saved (email, @handle, +E.164, or tenant id). */
  readonly payee: string;
  readonly label?: string;
  readonly addedAt: string;
  readonly updatedAt: string;
};

type OwnerBook = {
  contacts: ContactEntry[];
};

type ContactsFile = {
  version: 1;
  byOwner: Record<string, OwnerBook>;
};

export function resolveContactsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "contacts.json");
}

function emptyFile(): ContactsFile {
  return { version: 1, byOwner: {} };
}

function parseContactsFile(parsed: Record<string, unknown> | null, path: string): ContactsFile {
  if (!parsed) return emptyFile();
  if (parsed.version !== 1) {
    throw new Error(`corrupt contacts store (expected version 1): ${path}`);
  }
  if (!parsed.byOwner || typeof parsed.byOwner !== "object" || Array.isArray(parsed.byOwner)) {
    throw new Error(`corrupt contacts store (expected byOwner object): ${path}`);
  }
  return {
    version: 1,
    byOwner: { ...(parsed.byOwner as ContactsFile["byOwner"]) },
  };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<ContactsFile> {
  const path = resolveContactsPath(env);
  return parseContactsFile(await readJsonObjectFile(path, env), path);
}

async function mutateContactsFile<T>(
  env: NodeJS.ProcessEnv,
  change: (file: ContactsFile) => T
): Promise<T> {
  const path = resolveContactsPath(env);
  let result!: T;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseContactsFile(current, path);
      result = change(file);
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}

/** Normalize payee for storage / dedupe (not for display). */
export function normalizeContactPayee(raw: string): string {
  const input = raw.trim();
  if (!input) throw new Error("Payee required");
  if (looksLikePhone(input)) return normalizePhone(input);
  if (looksLikeEmail(input)) return normalizeEmail(input);
  if (input.startsWith("@") || looksLikeHandle(input)) return `@${normalizeHandle(input)}`;
  return input;
}

export function maskContactPayee(payee: string): string {
  if (looksLikePhone(payee)) return maskPhone(payee);
  if (looksLikeEmail(payee)) return maskEmail(payee);
  return payee;
}

/** Private IO helper backing {@link CreditsContactsService}. */
async function listContactsImpl(
  ownerTenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ContactEntry[]> {
  const owner = ownerTenantId.trim();
  if (!owner) throw new Error("ownerTenantId required");
  const file = await loadFile(env);
  const book = file.byOwner[owner];
  if (!book) return [];
  return [...book.contacts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Private IO helper backing {@link CreditsContactsService}. */
async function getContactImpl(
  ownerTenantId: string,
  contactId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ContactEntry | undefined> {
  const list = await listContactsImpl(ownerTenantId, env);
  return list.find((c) => c.contactId === contactId.trim());
}

export type AddContactInput = {
  ownerTenantId: string;
  payee: string;
  label?: string;
};

/** Private IO helper backing {@link CreditsContactsService}. */
async function addContactImpl(
  input: AddContactInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ contact: ContactEntry; created: boolean }> {
  const owner = input.ownerTenantId.trim();
  if (!owner) throw new Error("ownerTenantId required");
  const payee = normalizeContactPayee(input.payee);
  const label = input.label?.trim() || undefined;

  return mutateContactsFile(env, (file) => {
    const existingBook = file.byOwner[owner];
    const contacts = existingBook ? [...existingBook.contacts] : [];
    const existing = contacts.find((c) => normalizeContactPayee(c.payee) === payee);
    const now = new Date().toISOString();

    if (existing) {
      const updated: ContactEntry = {
        ...existing,
        payee,
        label: label ?? existing.label,
        updatedAt: now,
      };
      file.byOwner[owner] = {
        contacts: contacts.map((c) => (c.contactId === existing.contactId ? updated : c)),
      };
      return { contact: updated, created: false };
    }

    const contact: ContactEntry = {
      contactId: randomUUID(),
      payee,
      label,
      addedAt: now,
      updatedAt: now,
    };
    contacts.push(contact);
    file.byOwner[owner] = { contacts };
    return { contact, created: true };
  });
}

/** Private IO helper backing {@link CreditsContactsService}. */
async function removeContactImpl(
  ownerTenantId: string,
  contactId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const owner = ownerTenantId.trim();
  const id = contactId.trim();
  if (!owner || !id) return false;
  return mutateContactsFile(env, (file) => {
    const book = file.byOwner[owner];
    if (!book) return false;
    const nextContacts = book.contacts.filter((c) => c.contactId !== id);
    if (nextContacts.length === book.contacts.length) return false;
    file.byOwner[owner] = { contacts: nextContacts };
    return true;
  });
}

/** Private IO helper backing {@link CreditsContactsService}. */
async function resetContactsImpl(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await writeJsonObjectFileAtomic(resolveContactsPath(env), emptyFile(), { mode: 0o600, env });
}

export class ContactsError extends Data.TaggedError("ContactsError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

type ResolveContactPayeeInput = { contactId?: string; payee?: string };
type ResolveContactPayeeResult = {
  contact?: ContactEntry;
  recipient: ResolvedRecipient;
  payee: string;
};

/** Effect surface over the per-tenant contacts book (frequent payees). */
export class CreditsContactsService extends Context.Service<
  CreditsContactsService,
  {
    readonly list: (ownerTenantId: string) => Effect.Effect<ContactEntry[], ContactsError>;
    readonly get: (
      ownerTenantId: string,
      contactId: string
    ) => Effect.Effect<ContactEntry | undefined, ContactsError>;
    readonly add: (
      input: AddContactInput
    ) => Effect.Effect<{ contact: ContactEntry; created: boolean }, ContactsError>;
    readonly remove: (
      ownerTenantId: string,
      contactId: string
    ) => Effect.Effect<boolean, ContactsError>;
    readonly resolvePayee: (
      ownerTenantId: string,
      input: ResolveContactPayeeInput
    ) => Effect.Effect<ResolveContactPayeeResult, ContactsError>;
    readonly reset: () => Effect.Effect<void, ContactsError>;
  }
>()("clawql/CreditsContactsService") {}

export function creditsContactsLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<CreditsContactsService, never, CreditsDirectoryService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof ContactsError
          ? cause
          : new ContactsError({ reason: cause instanceof Error ? cause.message : reason, cause }),
    });

  return Layer.effect(
    CreditsContactsService,
    Effect.gen(function* () {
      const directory = yield* CreditsDirectoryService;

      const resolvePayee = (ownerTenantId: string, input: ResolveContactPayeeInput) =>
        Effect.gen(function* () {
          let payee = input.payee?.trim();
          let contact: ContactEntry | undefined;
          if (input.contactId?.trim()) {
            contact = yield* run("Failed to load contact", () =>
              getContactImpl(ownerTenantId, input.contactId!, env)
            );
            if (!contact) {
              return yield* Effect.fail(
                new ContactsError({ reason: `Unknown contact id ${input.contactId.trim()}` })
              );
            }
            payee = contact.payee;
          }
          if (!payee) {
            return yield* Effect.fail(
              new ContactsError({ reason: "Provide --contact-id or --to payee" })
            );
          }
          const resolvedPayee = payee;
          const recipient = yield* directory
            .resolveRecipient(resolvedPayee, {
              forceEmail: looksLikeEmail(resolvedPayee),
              forceHandle: resolvedPayee.startsWith("@"),
              forcePhone: looksLikePhone(resolvedPayee),
            })
            .pipe(
              Effect.mapError(
                (error) => new ContactsError({ reason: error.reason, cause: error.cause })
              )
            );
          return { contact, recipient, payee: resolvedPayee } satisfies ResolveContactPayeeResult;
        });

      return CreditsContactsService.of({
        list: (ownerTenantId) =>
          run("Failed to list contacts", () => listContactsImpl(ownerTenantId, env)),
        get: (ownerTenantId, contactId) =>
          run("Failed to load contact", () => getContactImpl(ownerTenantId, contactId, env)),
        add: (input) => run("Failed to add contact", () => addContactImpl(input, env)),
        remove: (ownerTenantId, contactId) =>
          run("Failed to remove contact", () => removeContactImpl(ownerTenantId, contactId, env)),
        resolvePayee,
        reset: () => run("Failed to reset contacts", () => resetContactsImpl(env)),
      });
    })
  );
}

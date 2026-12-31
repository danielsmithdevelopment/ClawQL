/** Types for `state-store.mjs`. Packages import these, not the source, to stay inside their `rootDir`. */
type Env = NodeJS.ProcessEnv;
/** The database URLs, for a hand-written environment that has no `CLAWQL_HOME`. */
export declare function stateUrls(): Env;
/** Save a store the way the product would. */
export declare function seedState(
  path: string,
  value: Record<string, unknown>,
  env?: Env
): Promise<void>;
/** Save chat sessions the way the product would: one file, or one encrypted row for each. */
export declare function seedAgentSessions(
  journalPath: string,
  sessions: readonly (Record<string, unknown> & {
    readonly id: string;
  })[],
  env?: Env,
  version?: number
): Promise<void>;
/** Leave a document job that export and readers cannot accept. */
export declare function damageDocumentJob(
  path: string,
  env?: Env,
  fileText?: string
): Promise<void>;
/** One saved document job, by its file path. */
export declare function readDocumentJob<T>(path: string, env?: Env): Promise<T>;
/**
 * Put one file of a home where the product keeps it: a state store becomes a
 * row when state is in Postgres, and everything else is a plain file.
 */
export declare function plantFile(
  path: string,
  content: string | Uint8Array,
  env?: Env
): Promise<void>;
/** The stored JSON text. Rejects when nothing is stored. */
export declare function readStateText(path: string, env?: Env): Promise<string>;
/** The stored JSON object. Rejects when nothing is stored. */
export declare function readState<T>(path: string, env?: Env): Promise<T>;
/** Changes whenever the store is written. Works on a damaged store too. */
export declare function stateRevision(path: string, env?: Env): Promise<string>;
/** Leave something stored that no reader can accept: torn JSON, or a row that is not an object. */
export declare function damageState(path: string, env?: Env, fileText?: string): Promise<void>;
/**
 * Cut the stored text at `at`, as a crash halfway through a write would, then
 * append `tail`. A row cannot hold half a JSON text, so there it is damaged.
 */
export declare function tearState(path: string, at: number, tail: string, env?: Env): Promise<void>;
/** Remove a store. Resolves to whether there was one. */
export declare function removeState(path: string, env?: Env): Promise<boolean>;
/** Whether anything is stored, readable or not. */
export declare function hasState(path: string, env?: Env): Promise<boolean>;
/** Only its owner can read the store: a 0600 file, or a row another org cannot see. */
export declare function isStatePrivate(path: string, env?: Env): Promise<boolean>;
/** Where one chat session is stored: the shared journal file, or its own row. */
export declare function agentSessionPath(journalPath: string, sessionId: string, env?: Env): string;
/** Stored paths under a folder, relative to it and sorted. Rejects when there are none. */
export declare function listState(dir: string, env?: Env): Promise<string[]>;
/**
 * Paths of every Postgres state row for this home that mentions `needle`, in any
 * org. Uses the superuser so row-level security cannot hide one. Empty in file
 * mode: search the disk there.
 */
export declare function stateRowsContaining(needle: string, env?: Env): Promise<string[]>;
/**
 * Document jobs and staged bytes that mention `needle`. Empty in file mode:
 * search the disk there.
 */
export declare function documentStoresContaining(needle: string, env?: Env): Promise<string[]>;
/** Make every write to a store fail. Returns the repair. */
export declare function breakStateWrites(path: string, env?: Env): Promise<() => Promise<void>>;
export type AuditLogTarget = {
  /** The JSONL file used in file mode. */
  readonly path: string;
  readonly orgId: string;
  readonly env?: Env;
};
/** Every stored audit record as JSONL, still encrypted. Rejects when there are none. */
export declare function readAuditLogText(log: AuditLogTarget): Promise<string>;
/**
 * Replace the stored audit records, as someone with full control of the disk or
 * the database could. The product's own logins cannot: the table is append-only.
 */
export declare function rewriteAuditLog(log: AuditLogTarget, text: string): Promise<void>;
/** Make every audit append for one org fail. Returns the repair. */
export declare function breakAuditLog(log: AuditLogTarget): Promise<() => Promise<void>>;
/**
 * Postgres only: hold the lock the product takes before an audit append, as a
 * second server stuck halfway through one would. Returns the release.
 */
export declare function holdAuditAppendLock(log: AuditLogTarget): Promise<() => Promise<void>>;
/**
 * Postgres rows of one company's long-lived stores, one per line: table and key, a tab,
 * then the value as JSON. Empty in file mode.
 */
export declare function orgStateRowsText(orgId: string, env?: Env): Promise<string>;
/**
 * Every Postgres state row and audit record of a home, as if each were a file there.
 * Chat threads are decrypted, so a search finds what they hold. Empty in file mode.
 */
export declare function allStateRows(env?: Env): Promise<{ path: string; text: string }[]>;
/** Forget the request counts kept in Postgres. File mode has none to forget. */
export declare function clearStateRateLimits(env?: Env): Promise<void>;

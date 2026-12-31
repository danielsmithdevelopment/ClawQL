/**
 * Seed, read, and break state stores in tests without caring where they live.
 * Files by default; Postgres rows when `CLAWQL_STATE_DATABASE_URL` is set.
 */
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  agentSessionIndexBody,
  decryptAgentSessionThread,
  deleteJsonObjectFile,
  encryptAgentSessionThread,
  getPostgresDocumentJob,
  listPostgresJsonObjectsByPrefix,
  loadPostgresAuditChainRecords,
  orgIdFromStatePath,
  pruneExpiredPostgresRateLimits,
  queryStateAsRoleForTests,
  readJsonObjectFile,
  relativeStatePath,
  resolveStateHome,
  resolveStateNamespace,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  upsertPostgresDocumentJob,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import pg from "pg";

import { stateTestUrls } from "./urls.mjs";

/** The database URLs, for a hand-written environment that has no `CLAWQL_HOME`. */
export function stateUrls() {
  const { CLAWQL_STATE_DATABASE_URL, CLAWQL_STATE_SYSTEM_DATABASE_URL } = process.env;
  return { CLAWQL_STATE_DATABASE_URL, CLAWQL_STATE_SYSTEM_DATABASE_URL };
}

/** Save a store the way the product would. */
export async function seedState(path, value, env = process.env) {
  await writeJsonObjectFileAtomic(path, value, { env });
}

/** Save chat sessions the way the product would: one file, or one encrypted row for each. */
export async function seedAgentSessions(journalPath, sessions, env = process.env, version = 2) {
  if (!shouldUsePostgresJsonState(journalPath, env)) {
    return seedState(journalPath, { version, sessions }, env);
  }
  const orgId = orgIdFromStatePath(journalPath, resolveStateHome(env));
  for (const session of sessions) {
    await seedState(
      agentSessionPath(journalPath, session.id, env),
      encryptAgentSessionThread({ ...session }, orgId, env),
      env
    );
  }
  const ids = sessions.map((session) => session.id);
  await seedState(journalPath, agentSessionIndexBody(ids), env);
}

function documentJobKey(path) {
  const match = /\/orgs\/([^/]+)\/Auth\/document-jobs\/([^/]+)\.json$/.exec(path);
  return match ? { orgId: match[1], jobId: match[2] } : null;
}

/** Leave a document job that export and readers cannot accept. */
export async function damageDocumentJob(path, env = process.env, fileText = "{") {
  const key = documentJobKey(path);
  if (!key || !stateDatabaseUrl(env)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, fileText, "utf8");
    return;
  }
  const now = new Date().toISOString();
  await upsertPostgresDocumentJob({
    orgId: key.orgId,
    row: {
      jobId: key.jobId,
      uploaderUserId: "damaged",
      status: "damaged",
      leaseOwner: null,
      leaseExpiresAt: null,
      startedAt: null,
      createdAt: now,
      updatedAt: now,
      payload: { torn: fileText },
    },
    env,
  });
}

/** One saved document job, by its file path. */
export async function readDocumentJob(path, env = process.env) {
  const key = documentJobKey(path);
  if (!key || !stateDatabaseUrl(env)) return JSON.parse(await readFile(path, "utf8"));
  const job = await getPostgresDocumentJob({ ...key, env });
  if (!job) throw new Error(`no document job row for ${path}`);
  return job;
}

async function seedDocumentJobRow(key, job, env) {
  const text = (value) => (typeof value === "string" ? value : null);
  await upsertPostgresDocumentJob({
    orgId: key.orgId,
    row: {
      jobId: key.jobId,
      uploaderUserId: String(job.uploaderUserId),
      status: String(job.status),
      leaseOwner: text(job.leaseOwner),
      leaseExpiresAt: text(job.leaseExpiresAt),
      startedAt: text(job.startedAt),
      createdAt: String(job.createdAt),
      updatedAt: String(job.updatedAt),
      payload: job,
    },
    env,
  });
}

/**
 * Put one file of a home where the product keeps it: a state store becomes a
 * row when state is in Postgres, and everything else is a plain file.
 */
export async function plantFile(path, content, env = process.env) {
  const json = () => JSON.parse(String(content));
  const jobKey = documentJobKey(path);
  if (jobKey && stateDatabaseUrl(env)) return seedDocumentJobRow(jobKey, json(), env);
  if (shouldUsePostgresJsonState(path, env)) {
    if (!path.endsWith("/agent-sessions.json")) return seedState(path, json(), env);
    return seedAgentSessions(path, json().sessions, env);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** The stored JSON text. Rejects when nothing is stored. */
export async function readStateText(path, env = process.env) {
  if (!shouldUsePostgresJsonState(path, env)) return readFile(path, "utf8");
  const stored = await readJsonObjectFile(path, env);
  if (!stored) throw new Error(`no state row for ${path}`);
  return `${JSON.stringify(stored, null, 2)}\n`;
}

/** The stored JSON object. Rejects when nothing is stored. */
export async function readState(path, env = process.env) {
  return JSON.parse(await readStateText(path, env));
}

/** Run SQL with the product's own login, under the role that owns the path's rows. */
async function queryStore(path, env, sql) {
  const home = resolveStateHome(env);
  const orgId = orgIdFromStatePath(path, home);
  return queryStateAsRoleForTests({
    role: orgId ? "tenant" : "system",
    orgId,
    env,
    sql,
    params: [resolveStateNamespace(env), relativeStatePath(path, home), orgId],
  });
}

/** Changes whenever the store is written. Works on a damaged store too. */
export async function stateRevision(path, env = process.env) {
  if (!shouldUsePostgresJsonState(path, env)) {
    const { mtimeNs } = await stat(path, { bigint: true });
    return `${mtimeNs}:${await readFile(path, "utf8")}`;
  }
  const { rows } = await queryStore(
    path,
    env,
    "SELECT version FROM clawql_state WHERE home = $1 AND path = $2 AND org_id IS NOT DISTINCT FROM $3"
  );
  if (rows.length === 0) throw new Error(`no state row for ${path}`);
  return String(rows[0].version);
}

/** Leave something stored that no reader can accept: torn JSON, or a row that is not an object. */
export async function damageState(path, env = process.env, fileText = "{") {
  if (!shouldUsePostgresJsonState(path, env)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, fileText, "utf8");
    return;
  }
  await queryStore(
    path,
    env,
    `INSERT INTO clawql_state (home, path, org_id, version, body)
     VALUES ($1, $2, $3, 1, '[]'::jsonb)
     ON CONFLICT (home, path) DO UPDATE
     SET body = EXCLUDED.body, version = clawql_state.version + 1`
  );
}

/**
 * Cut the stored text at `at`, as a crash halfway through a write would, then
 * append `tail`. A row cannot hold half a JSON text, so there it is damaged.
 */
export async function tearState(path, at, tail, env = process.env) {
  if (shouldUsePostgresJsonState(path, env)) return damageState(path, env);
  await truncate(path, at);
  await appendFile(path, tail);
}

/** Remove a store. Resolves to whether there was one. */
export async function removeState(path, env = process.env) {
  return deleteJsonObjectFile(path, env);
}

/** Whether anything is stored, readable or not. */
export async function hasState(path, env = process.env) {
  if (!shouldUsePostgresJsonState(path, env)) {
    return stat(path).then(
      () => true,
      () => false
    );
  }
  const { rows } = await queryStore(
    path,
    env,
    "SELECT 1 FROM clawql_state WHERE home = $1 AND path = $2 AND org_id IS NOT DISTINCT FROM $3"
  );
  return rows.length > 0;
}

/** Only its owner can read the store: a 0600 file, or a row another org cannot see. */
export async function isStatePrivate(path, env = process.env) {
  if (!shouldUsePostgresJsonState(path, env)) return ((await stat(path)).mode & 0o777) === 0o600;
  if (!(await hasState(path, env))) throw new Error(`no state row for ${path}`);
  const { rows } = await queryStateAsRoleForTests({
    role: "tenant",
    orgId: "org_another_company",
    env,
    sql: "SELECT 1 FROM clawql_state WHERE home = $1 AND path = $2",
    params: [resolveStateNamespace(env), relativeStatePath(path, resolveStateHome(env))],
  });
  return rows.length === 0;
}

/** Where one chat session is stored: the shared journal file, or its own row. */
export function agentSessionPath(journalPath, sessionId, env = process.env) {
  return shouldUsePostgresJsonState(journalPath, env)
    ? join(dirname(journalPath), "agent-sessions", `${sessionId}.json`)
    : journalPath;
}

/** Stored paths under a folder, relative to it and sorted. Rejects when there are none. */
export async function listState(dir, env = process.env) {
  if (!stateDatabaseUrl(env)) return (await readdir(dir)).sort();
  const home = resolveStateHome(env);
  const prefix = `${relativeStatePath(dir, home)}/`;
  const orgId = orgIdFromStatePath(join(dir, "_"), home);
  const rows = await listPostgresJsonObjectsByPrefix({ orgId, pathPrefix: prefix, env });
  if (rows.length === 0) throw new Error(`no state rows under ${dir}`);
  return rows.map((row) => row.path.slice(prefix.length)).sort();
}

/** Run one statement on a separate connection, outside the product's pools. */
async function withClient(url, run) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Paths of every Postgres state row for this home that mentions `needle`, in any
 * org. Uses the superuser so row-level security cannot hide one. Empty in file
 * mode: search the disk there.
 */
export async function stateRowsContaining(needle, env = process.env) {
  if (!stateDatabaseUrl(env)) return [];
  return withClient(stateTestUrls().bootstrap, async (client) => {
    const { rows } = await client.query(
      `SELECT path FROM clawql_state
       WHERE home = $1 AND strpos(concat_ws(' ', path, org_id, body::text), $2) > 0
       ORDER BY path`,
      [resolveStateNamespace(env), needle]
    );
    return rows.map((row) => row.path);
  });
}

/**
 * Document jobs and staged bytes that mention `needle`. Empty in file mode:
 * search the disk there.
 */
export async function documentStoresContaining(needle, env = process.env) {
  if (!stateDatabaseUrl(env)) return [];
  return withClient(stateTestUrls().bootstrap, async (client) => {
    const home = resolveStateNamespace(env);
    const jobs = await client.query(
      `SELECT org_id, job_id FROM clawql_document_jobs
       WHERE home = $1 AND strpos(concat_ws(' ', org_id, job_id, payload::text), $2) > 0
       ORDER BY org_id, job_id`,
      [home, needle]
    );
    const staging = await client.query(
      `SELECT org_id, job_id FROM clawql_document_staging
       WHERE home = $1 AND position(convert_to($2, 'UTF8') in bytes) > 0
       ORDER BY org_id, job_id`,
      [home, needle]
    );
    return [
      ...jobs.rows.map((row) => `orgs/${row.org_id}/Auth/document-jobs/${row.job_id}.json`),
      ...staging.rows.map((row) => `orgs/${row.org_id}/Documents/.staging/${row.job_id}`),
    ];
  });
}

/** Make Postgres refuse writes to one row or one audit log. The trigger is in `global-setup.mjs`. */
async function refuseWrites(store, key, env) {
  const fault = [store, resolveStateNamespace(env), key];
  await withClient(stateDatabaseUrl(env), (client) =>
    client.query("INSERT INTO clawql_state_test_faults VALUES ($1, $2, $3)", fault)
  );
  return () =>
    withClient(stateDatabaseUrl(env), async (client) => {
      await client.query(
        "DELETE FROM clawql_state_test_faults WHERE store = $1 AND home = $2 AND key = $3",
        fault
      );
    });
}

/** Make every write to a store fail. Returns the repair. */
export async function breakStateWrites(path, env = process.env) {
  if (shouldUsePostgresJsonState(path, env)) {
    return refuseWrites("clawql_state", relativeStatePath(path, resolveStateHome(env)), env);
  }
  await mkdir(path, { recursive: true });
  return () => rm(path, { recursive: true, force: true });
}

/** Every stored audit record as JSONL, still encrypted. Rejects when there are none. */
export async function readAuditLogText(log) {
  const env = log.env ?? process.env;
  if (!stateDatabaseUrl(env)) return readFile(log.path, "utf8");
  const records = await loadPostgresAuditChainRecords({ orgId: log.orgId, env });
  if (records.length === 0) throw new Error(`no audit records for ${log.orgId}`);
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

/**
 * Replace the stored audit records, as someone with full control of the disk or
 * the database could. The product's own logins cannot: the table is append-only.
 */
export async function rewriteAuditLog(log, text) {
  const env = log.env ?? process.env;
  if (!stateDatabaseUrl(env)) {
    await mkdir(dirname(log.path), { recursive: true });
    await writeFile(log.path, text, "utf8");
    return;
  }
  const scope = [resolveStateNamespace(env), log.orgId];
  await withClient(stateTestUrls().bootstrap, async (client) => {
    await client.query("BEGIN");
    // Skips the append-only triggers for this transaction only.
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM clawql_audit_chain WHERE home = $1 AND org_id = $2", scope);
    let damagedSeq = 0;
    for (const line of text.split("\n").filter(Boolean)) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        record = null;
      }
      // A torn line cannot be a sealed record. Store it as text so verification
      // still names that entry as damaged.
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        damagedSeq += 1;
        await client.query(
          `INSERT INTO clawql_audit_chain (home, org_id, seq, record_id, prev_hash, hash, record)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            ...scope,
            damagedSeq,
            `damaged-${damagedSeq}`,
            "damaged",
            "damaged",
            JSON.stringify({ torn: line }),
          ]
        );
        continue;
      }
      damagedSeq = Number(record.seq) || damagedSeq + 1;
      await client.query(
        `INSERT INTO clawql_audit_chain (home, org_id, seq, record_id, prev_hash, hash, record)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [...scope, record.seq, record.id, record.prev_hash, record.hash, line]
      );
    }
    await client.query("COMMIT");
  });
}

/** Make every audit append for one org fail. Returns the repair. */
export async function breakAuditLog(log) {
  const env = log.env ?? process.env;
  if (stateDatabaseUrl(env)) return refuseWrites("clawql_audit_chain", log.orgId, env);
  await rm(log.path, { recursive: true, force: true });
  await mkdir(log.path, { recursive: true });
  return () => rm(log.path, { recursive: true, force: true });
}

/**
 * Postgres only: hold the lock the product takes before an audit append, as a
 * second server stuck halfway through one would. Returns the release.
 */
export async function holdAuditAppendLock(log) {
  const env = log.env ?? process.env;
  const client = new pg.Client({ connectionString: stateDatabaseUrl(env) });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
    `clawql_audit_chain:${JSON.stringify([resolveStateNamespace(env), log.orgId])}`,
  ]);
  return () => client.end();
}

/** Postgres rows of one company's long-lived stores. Empty in file mode. */
export async function orgStateRowsText(orgId, env = process.env) {
  if (!stateDatabaseUrl(env)) return "";
  const read = (sql) =>
    queryStateAsRoleForTests({
      role: "tenant",
      orgId,
      env,
      sql,
      params: [resolveStateNamespace(env), orgId],
    }).then((result) => result.rows);
  const from = "WHERE home = $1 AND org_id = $2";
  const rows = [
    ...(await read(
      `SELECT 'clawql_state ' || path AS name, body AS value FROM clawql_state ${from} ORDER BY path`
    )),
    ...(await read(
      `SELECT 'clawql_audit_chain seq ' || seq AS name, record AS value
       FROM clawql_audit_chain ${from} ORDER BY seq`
    )),
    ...(await read(
      `SELECT 'clawql_document_jobs ' || job_id AS name, payload AS value
       FROM clawql_document_jobs ${from} ORDER BY job_id`
    )),
  ];
  return rows.map((row) => `${row.name}\t${JSON.stringify(row.value)}`).join("\n");
}

/**
 * Every Postgres state row and audit record of a home, as if each were a file there.
 * Chat threads are decrypted, so a search finds what they hold. Empty in file mode.
 */
export async function allStateRows(env = process.env) {
  if (!stateDatabaseUrl(env)) return [];
  const home = resolveStateHome(env);
  return withClient(stateTestUrls().bootstrap, async (client) => {
    const scope = [resolveStateNamespace(env)];
    const state = await client.query(
      "SELECT path, org_id, body FROM clawql_state WHERE home = $1",
      scope
    );
    const audit = await client.query(
      "SELECT org_id, record FROM clawql_audit_chain WHERE home = $1",
      scope
    );
    return [
      ...state.rows.map((row) => ({
        path: join(home, row.path),
        text: JSON.stringify(
          row.body.encryptedSecrets
            ? decryptAgentSessionThread(row.body, row.org_id, env)
            : row.body
        ),
      })),
      ...audit.rows.map((row) => ({
        path: join(home, "audit", row.org_id),
        text: JSON.stringify(row.record),
      })),
    ];
  });
}

/** Forget the request counts kept in Postgres. File mode has none to forget. */
export async function clearStateRateLimits(env = process.env) {
  if (stateDatabaseUrl(env)) {
    await pruneExpiredPostgresRateLimits({ nowMs: Number.MAX_SAFE_INTEGER, env });
  }
}

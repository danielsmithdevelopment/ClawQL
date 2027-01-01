import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Context, Data, Effect, Layer } from "effect";
import type { PaymentWormEntry } from "../audit/events.js";
import { listPaymentAuditEntries, verifyPaymentAuditLog } from "../audit/worm.js";
import { bookEntries } from "./book-payouts.js";
import { entryHasMonetaryAmount } from "./classify.js";
import { loadAccountingMap, resolveGlCode } from "./map.js";
import type {
  AccountingExportFormat,
  AccountingExportResult,
  AccountingExportRow,
} from "./types.js";

function parseBound(isoOrDate: string, endOfDay: boolean): number {
  const raw = isoOrDate.trim();
  if (!raw) return endOfDay ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const hasTime = raw.includes("T");
  const d = new Date(hasTime ? raw : endOfDay ? `${raw}T23:59:59.999Z` : `${raw}T00:00:00.000Z`);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid date bound: ${isoOrDate}`);
  }
  return ms;
}

function filterByPeriod(
  rows: AccountingExportRow[],
  from: string,
  to: string
): AccountingExportRow[] {
  const fromMs = parseBound(from, false);
  const toMs = parseBound(to, true);
  return rows.filter((row) => {
    const ts = new Date(row.date).getTime();
    return Number.isFinite(ts) && ts >= fromMs && ts <= toMs;
  });
}

export function buildAccountingExportRows(
  entries: PaymentWormEntry[],
  map: Awaited<ReturnType<typeof loadAccountingMap>> = {}
): AccountingExportRow[] {
  const rows: AccountingExportRow[] = [];
  for (const { entry, accounting } of bookEntries(entries)) {
    if (!entryHasMonetaryAmount(entry)) continue;
    const usd = entry.payload.amount_usd;
    const usdc = entry.payload.amount_usdc;
    const pushRow = (amount: number, currency: "USD" | "USDC") => {
      rows.push({
        date: entry.ts,
        eventKind: entry.action,
        category: accounting.category,
        direction: accounting.direction,
        taxTreatment: accounting.taxTreatment ?? "unknown",
        amount,
        currency,
        tenantId: entry.payload.tenant_id,
        counterpartyId: accounting.counterpartyId ?? "",
        counterpartyKind: accounting.counterpartyKind ?? "",
        correlationId: entry.correlationId ?? "",
        provider: entry.payload.provider,
        resource: entry.payload.resource ?? "",
        glCode: resolveGlCode(accounting.category, map),
        summary: entry.summary,
      });
    };
    if (typeof usd === "number" && Number.isFinite(usd) && usd !== 0) {
      pushRow(usd, "USD");
    }
    if (typeof usdc === "number" && Number.isFinite(usdc) && usdc !== 0) {
      pushRow(usdc, "USDC");
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

function csvEscape(value: string | number): string {
  const s = String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

const CSV_COLUMNS: (keyof AccountingExportRow)[] = [
  "date",
  "eventKind",
  "category",
  "direction",
  "taxTreatment",
  "amount",
  "currency",
  "tenantId",
  "counterpartyId",
  "counterpartyKind",
  "correlationId",
  "provider",
  "resource",
  "glCode",
  "summary",
];

export function formatAccountingCsv(rows: AccountingExportRow[]): string {
  const header = CSV_COLUMNS.join(",");
  const lines = rows.map((row) => CSV_COLUMNS.map((c) => csvEscape(row[c])).join(","));
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/** QuickBooks-friendly bank-style CSV (Date, Description, Amount). */
export function formatQbCsv(rows: AccountingExportRow[]): string {
  const header = "Date,Description,Amount,Account,Currency,Memo";
  const lines = rows.map((row) => {
    const signed = row.direction === "outflow" ? -Math.abs(row.amount) : Math.abs(row.amount);
    const desc = `${row.eventKind} ${row.category}`.trim();
    return [
      csvEscape(row.date.slice(0, 10)),
      csvEscape(desc),
      csvEscape(signed.toFixed(2)),
      csvEscape(row.glCode),
      csvEscape(row.currency),
      csvEscape(row.correlationId || row.resource),
    ].join(",");
  });
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/** Xero bank-style CSV. */
export function formatXeroCsv(rows: AccountingExportRow[]): string {
  const header = "Date,Amount,Payee,Description,Reference,AccountCode";
  const lines = rows.map((row) => {
    const signed = row.direction === "outflow" ? -Math.abs(row.amount) : Math.abs(row.amount);
    return [
      csvEscape(row.date.slice(0, 10)),
      csvEscape(signed.toFixed(2)),
      csvEscape(row.counterpartyId || row.tenantId),
      csvEscape(`${row.eventKind} ${row.summary}`.slice(0, 200)),
      csvEscape(row.correlationId || row.resource),
      csvEscape(row.glCode),
    ].join(",");
  });
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export function serializeAccountingExport(
  result: AccountingExportResult,
  format: AccountingExportFormat
): string {
  if (format === "json") {
    return `${JSON.stringify(result, null, 2)}\n`;
  }
  if (format === "qb-csv") return formatQbCsv(result.rows);
  if (format === "xero-csv") return formatXeroCsv(result.rows);
  return formatAccountingCsv(result.rows);
}

export type BuildAccountingExportOptions = {
  from: string;
  to: string;
  format?: AccountingExportFormat;
  skipVerify?: boolean;
  limit?: number;
  env?: NodeJS.ProcessEnv;
};

/** @deprecated Prefer AccountingExportService.build — Promise façade retained for legacy callers. */
async function buildAccountingExportImpl(
  options: BuildAccountingExportOptions
): Promise<AccountingExportResult> {
  const env = options.env ?? process.env;
  const format = options.format ?? "csv";
  let verifyOk = true;
  if (!options.skipVerify) {
    const verify = await verifyPaymentAuditLog(env);
    if (!verify.ok) {
      const detail = verify.issues
        .slice(0, 5)
        .map((i) => `seq ${i.seq}: ${i.reason}`)
        .join("; ");
      throw new Error(
        `Payment audit chain failed — refuse accounting export (${verify.issues.length} issue(s))${detail ? `: ${detail}` : ""}`
      );
    }
    verifyOk = verify.ok;
  }

  const map = await loadAccountingMap(env);
  // Rows first: the entries of one payout can be in different periods.
  const entries = await listPaymentAuditEntries(options.limit ?? 100_000, env);
  const rows = filterByPeriod(buildAccountingExportRows(entries, map), options.from, options.to);
  return {
    from: options.from,
    to: options.to,
    format,
    rowCount: rows.length,
    totalUsd: rows.filter((r) => r.currency === "USD").reduce((s, r) => s + r.amount, 0),
    totalUsdc: rows.filter((r) => r.currency === "USDC").reduce((s, r) => s + r.amount, 0),
    rows,
    verifyOk,
  };
}

export function buildAccountingExportEffect(
  options: BuildAccountingExportOptions
): Effect.Effect<AccountingExportResult, Error> {
  return Effect.tryPromise({
    try: () => buildAccountingExportImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link buildAccountingExportEffect} for Effect callers. */
export async function buildAccountingExport(
  options: BuildAccountingExportOptions
): Promise<AccountingExportResult> {
  return Effect.runPromise(buildAccountingExportEffect(options));
}

/** @deprecated Prefer AccountingExportService.write — Promise façade retained for legacy callers. */
async function writeAccountingExportImpl(
  result: AccountingExportResult,
  outputPath: string
): Promise<void> {
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serializeAccountingExport(result, result.format), "utf8");
}

export function writeAccountingExportEffect(
  result: AccountingExportResult,
  outputPath: string
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => writeAccountingExportImpl(result, outputPath),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link writeAccountingExportEffect} for Effect callers. */
export async function writeAccountingExport(
  result: AccountingExportResult,
  outputPath: string
): Promise<void> {
  return Effect.runPromise(writeAccountingExportEffect(result, outputPath));
}

export class AccountingExportError extends Data.TaggedError("AccountingExportError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

/**
 * Effect surface over accounting exports (WORM audit → CSV/QuickBooks/Xero/JSON).
 * `build` refuses to emit when the payment audit chain fails verification.
 */
export class AccountingExportService extends Context.Service<
  AccountingExportService,
  {
    readonly build: (
      options: BuildAccountingExportOptions
    ) => Effect.Effect<AccountingExportResult, AccountingExportError>;
    readonly write: (
      result: AccountingExportResult,
      outputPath: string
    ) => Effect.Effect<void, AccountingExportError>;
    readonly serialize: (
      result: AccountingExportResult,
      format: AccountingExportFormat
    ) => Effect.Effect<string, AccountingExportError>;
  }
>()("clawql/AccountingExportService") {}

export function accountingExportLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<AccountingExportService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof AccountingExportError
          ? cause
          : new AccountingExportError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    AccountingExportService,
    AccountingExportService.of({
      build: (options) =>
        run("Failed to build accounting export", () =>
          buildAccountingExport({ ...options, env: options.env ?? env })
        ),
      write: (result, outputPath) =>
        run("Failed to write accounting export", () => writeAccountingExport(result, outputPath)),
      serialize: (result, format) =>
        Effect.try({
          try: () => serializeAccountingExport(result, format),
          catch: (cause) =>
            new AccountingExportError({
              reason: cause instanceof Error ? cause.message : "Failed to serialize export",
              cause,
            }),
        }),
    })
  );
}

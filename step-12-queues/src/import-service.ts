import type { TenantDb, TenantRunner } from "./db";
import {
  IMPORT_COUNTS_SQL,
  IMPORT_FAILED_ROWS_SQL,
  IMPORT_FAILED_SUMMARY_SQL,
  IMPORT_FINALIZE_SQL,
  IMPORT_INSERT_ROWS_SQL,
  IMPORT_INSERT_SQL,
  IMPORT_REFUSE_ROWS_SQL,
  IMPORT_REFUSE_SQL,
  IMPORT_ROW_MARK_DONE_SQL,
  IMPORT_ROW_MARK_FAILED_SQL,
  IMPORT_ROWS_MARK_FAILED_SQL,
  IMPORT_ROWS_SELECT_SQL,
  IMPORT_SELECT_FOR_USER_SQL,
  IMPORT_SELECT_SQL,
} from "./imports-queries";
import {
  ORDER_STATUSES,
  isValidIsoDate,
  type OrderStatus,
} from "./sales-queries";
import { tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";

/** Bulk order import limits and the queue names used by wrangler.jsonc. */
export const ORDER_IMPORT_QUEUE_NAME = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORT_DLQ_QUEUE_NAME =
  "learn-mcp-step-12-order-imports-dlq";
export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_ROWS = 1000;
export const MAX_IMPORT_CSV_BYTES = 128 * 1024;
export const MAX_IMPORT_QUANTITY = 1_000_000;
export const MAX_FAILED_ROWS_SHOWN = 10;
export const MAX_FAILED_SUMMARY_GROUPS = 10;
export const MAX_IMPORT_REASON_LENGTH = 500;
export const IMPORT_RETRY_DELAY_SECONDS = 20;

/** CSV header, in this exact order. */
export const IMPORT_HEADER = [
  "customer_id",
  "product_id",
  "quantity",
  "order_date",
  "status",
] as const;

export const IMPORT_DLQ_REASON =
  "The import batch kept failing and was moved to the dead-letter queue; this row was not imported.";

export type ImportStatus = "processing" | "completed" | "refused";
export type ImportRowStatus = "pending" | "done" | "failed";

export interface ImportRecord {
  importId: string;
  createdBy: string;
  rowCount: number;
  batchCount: number;
  status: ImportStatus;
  reason: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ImportRowRecord {
  rowNo: number;
  status: ImportRowStatus;
  orderId: string | null;
  reason: string | null;
}

export interface ImportStatusReport {
  importId: string;
  status: ImportStatus;
  reason: string | null;
  finished: boolean;
  total: number;
  done: number;
  failed: number;
  pending: number;
  failedRows: Array<{ rowNo: number; reason: string }>;
  failedSummary: Array<{ reason: string; count: number }>;
}

export interface CreateImportInput {
  importId: string;
  rowCount: number;
  batchCount: number;
}

/** The database surface the tools and queue consumer use for imports. */
export interface ImportService {
  createImport(
    ctx: TenantContext,
    input: CreateImportInput
  ): Promise<ImportRecord>;
  /** Tenant-scoped lookup used by the consumer to verify the import exists. */
  getImport(
    ctx: TenantContext,
    importId: string
  ): Promise<ImportRecord | null>;
  getRows(
    ctx: TenantContext,
    importId: string,
    rowNos: number[]
  ): Promise<ImportRowRecord[]>;
  markRowDone(
    ctx: TenantContext,
    importId: string,
    rowNo: number,
    orderId: string
  ): Promise<boolean>;
  markRowFailed(
    ctx: TenantContext,
    importId: string,
    rowNo: number,
    reason: string
  ): Promise<boolean>;
  markRowsFailed(
    ctx: TenantContext,
    importId: string,
    rowNos: number[],
    reason: string
  ): Promise<number>;
  /** Marks the import refused and every still-pending row failed. */
  refuseImport(
    ctx: TenantContext,
    importId: string,
    reason: string
  ): Promise<boolean>;
  /** Marks a processing import completed once no row is still pending. */
  finalizeImport(ctx: TenantContext, importId: string): Promise<boolean>;
  /** Status for one import, only when ctx.userId created it. */
  getStatus(
    ctx: TenantContext,
    importId: string
  ): Promise<ImportStatusReport | null>;
}

/** A queue message: one batch of CSV rows wrapped in the tenant envelope. */
export interface ImportMessageRow {
  rowNo: number;
  fields: string[];
}

export interface OrderImportMessage {
  envelope: TenantEnvelope;
  importId: string;
  batchNo: number;
  rows: ImportMessageRow[];
}

/** Producer surface used by bulk_import_orders (Cloudflare Queue satisfies it). */
export interface ImportQueueProducer {
  sendBatch(
    messages: Iterable<{ body: OrderImportMessage }>
  ): Promise<unknown>;
}

export class ImportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportInputError";
  }
}

export function trimImportReason(reason: string): string {
  const oneLine = reason.replace(/\s+/g, " ").trim();
  const text = oneLine.length > 0 ? oneLine : "The row could not be imported.";
  return text.slice(0, MAX_IMPORT_REASON_LENGTH);
}

export function newImportId(): string {
  return `imp-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Deterministic order ID for CSV row `rowNo` of `importId`. Reusing the same ID
 * on a retried message makes Neon return the already-saved order instead of
 * inserting a duplicate, even if the previous attempt crashed after the order
 * committed but before import_rows was marked done.
 */
export function importOrderId(importId: string, rowNo: number): string {
  const compact = importId.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 16);
  return `IMP-${compact}-R${rowNo}`;
}

/**
 * Minimal RFC 4180-style CSV reader: comma-separated fields, double-quoted
 * fields with "" escapes, CRLF/LF/CR line endings, and fully blank rows
 * skipped. BOM at the start is ignored. Throws ImportInputError for an
 * unterminated quote.
 */
export function parseCsvRows(csv: string): string[][] {
  const text = csv.charCodeAt(0) === 0xfeff ? csv.slice(1) : csv;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  const finishRow = () => {
    row.push(field);
    if (row.some((value) => value.trim().length > 0)) rows.push(row);
    row = [];
    field = "";
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      finishRow();
    } else {
      field += ch;
      i += 1;
    }
  }

  if (inQuotes) {
    throw new ImportInputError(
      "CSV has an unterminated quoted field. Close every quote and try again."
    );
  }
  if (field.length > 0 || row.length > 0) finishRow();
  return rows;
}

export interface ParsedImportCsv {
  dataRows: string[][];
}

/**
 * Producer-side checks: byte limit, exact header, and row count. Per-row values
 * are validated later by the queue consumer so bad rows become failed rows in
 * get_import_status instead of rejected CSVs.
 */
export function parseImportCsv(csv: string): ParsedImportCsv {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_IMPORT_CSV_BYTES) {
    throw new ImportInputError(
      `CSV is too large: ${bytes} bytes, limit is ${MAX_IMPORT_CSV_BYTES} bytes. Split it into smaller files.`
    );
  }

  const rows = parseCsvRows(csv);
  if (rows.length === 0) {
    throw new ImportInputError(
      `CSV is empty. The first line must be the header: ${IMPORT_HEADER.join(",")}.`
    );
  }

  const header = rows[0].map((column) => column.trim().toLowerCase());
  const headerMatches =
    header.length === IMPORT_HEADER.length &&
    IMPORT_HEADER.every((name, index) => header[index] === name);
  if (!headerMatches) {
    throw new ImportInputError(
      `CSV header must be exactly: ${IMPORT_HEADER.join(",")}.`
    );
  }

  const dataRows = rows.slice(1);
  if (dataRows.length === 0) {
    throw new ImportInputError(
      "CSV has a valid header but no data rows. Add at least one order row."
    );
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(
      `CSV has ${dataRows.length} data rows, limit is ${MAX_IMPORT_ROWS}. Split it into smaller imports.`
    );
  }

  return { dataRows };
}

export type ImportRowValidation =
  | {
      ok: true;
      value: {
        customerId: string;
        productId: string;
        quantity: number;
        orderDate: string;
        status: OrderStatus;
      };
    }
  | { ok: false; reason: string };

/** Consumer-side validation for one CSV data row. */
export function validateImportRow(
  rawFields: readonly string[]
): ImportRowValidation {
  const fields = rawFields.map((field) => field.trim());
  if (fields.length !== IMPORT_HEADER.length) {
    return {
      ok: false,
      reason: `Expected ${IMPORT_HEADER.length} columns (${IMPORT_HEADER.join(",")}), got ${fields.length}.`,
    };
  }

  const [customerId, productId, quantityRaw, orderDate, status] = fields;
  if (customerId.length === 0) {
    return { ok: false, reason: "Missing customer_id." };
  }
  if (customerId.length > 64) {
    return { ok: false, reason: "customer_id is longer than 64 characters." };
  }
  if (productId.length === 0) {
    return { ok: false, reason: "Missing product_id." };
  }
  if (productId.length > 64) {
    return { ok: false, reason: "product_id is longer than 64 characters." };
  }
  if (!/^\d+$/.test(quantityRaw)) {
    return {
      ok: false,
      reason: `quantity must be a whole number between 1 and ${MAX_IMPORT_QUANTITY}.`,
    };
  }
  const quantity = Number(quantityRaw);
  if (
    !Number.isSafeInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_IMPORT_QUANTITY
  ) {
    return {
      ok: false,
      reason: `quantity must be a whole number between 1 and ${MAX_IMPORT_QUANTITY}.`,
    };
  }
  if (!isValidIsoDate(orderDate)) {
    return {
      ok: false,
      reason: "order_date must be a real calendar date in YYYY-MM-DD form.",
    };
  }
  if (!(ORDER_STATUSES as readonly string[]).includes(status)) {
    return {
      ok: false,
      reason: `status must be one of: ${ORDER_STATUSES.join(", ")}.`,
    };
  }

  return {
    ok: true,
    value: {
      customerId,
      productId,
      quantity,
      orderDate,
      status: status as OrderStatus,
    },
  };
}

/** Splits parsed rows into queue messages of at most 50 rows, enveloped. */
export function buildImportMessages(
  ctx: TenantContext,
  importId: string,
  dataRows: readonly (readonly string[])[]
): OrderImportMessage[] {
  const messages: OrderImportMessage[] = [];
  for (let start = 0; start < dataRows.length; start += IMPORT_BATCH_SIZE) {
    const batch = dataRows.slice(start, start + IMPORT_BATCH_SIZE);
    messages.push({
      envelope: tenantEnvelope(ctx, importId),
      importId,
      batchNo: Math.floor(start / IMPORT_BATCH_SIZE) + 1,
      rows: batch.map((fields, index) => ({
        rowNo: start + index + 1,
        fields: [...fields],
      })),
    });
  }
  return messages;
}

function cleanForText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Formats get_import_status as a small, bounded text report. */
export function importStatusText(report: ImportStatusReport): string {
  const lines: string[] = [];
  lines.push(
    `Import ${report.importId}: finished=${report.finished ? "yes" : "no"} (status: ${report.status}).`
  );
  if (report.reason) {
    lines.push(`Reason: ${cleanForText(report.reason)}`);
  }
  lines.push(
    `Rows: ${report.total} total, ${report.done} done, ${report.failed} failed, ${report.pending} pending.`
  );

  if (report.failed === 0) {
    lines.push("Failed rows: none.");
  } else {
    const shown = report.failedRows.length;
    lines.push(
      shown < report.failed
        ? `Failed rows (first ${shown} of ${report.failed}):`
        : "Failed rows:"
    );
    for (const row of report.failedRows) {
      lines.push(`- row ${row.rowNo}: ${cleanForText(row.reason)}`);
    }
    if (shown < report.failed) {
      lines.push("Failure summary (top reasons):");
      for (const group of report.failedSummary) {
        lines.push(`- ${group.count} x ${cleanForText(group.reason)}`);
      }
    }
  }
  return lines.join("\n");
}

interface ImportDbRow {
  import_id: string;
  created_by: string;
  row_count: number;
  batch_count: number;
  status: string;
  reason: string | null;
  created_at: string;
  finished_at: string | null;
}

function toImportRecord(row: ImportDbRow): ImportRecord {
  return {
    importId: row.import_id,
    createdBy: row.created_by,
    rowCount: Number(row.row_count),
    batchCount: Number(row.batch_count),
    status: row.status as ImportStatus,
    reason: row.reason,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

async function queryRows(
  db: TenantDb,
  ctx: TenantContext,
  importId: string,
  rowNos: number[]
): Promise<ImportRowRecord[]> {
  if (rowNos.length === 0) return [];
  const result = await db.query<{
    row_no: number;
    status: string;
    order_id: string | null;
    reason: string | null;
  }>(IMPORT_ROWS_SELECT_SQL, [ctx.orgId, importId, rowNos]);
  return result.rows.map((row) => ({
    rowNo: Number(row.row_no),
    status: row.status as ImportRowStatus,
    orderId: row.order_id,
    reason: row.reason,
  }));
}

export function createPostgresImportService(
  runner: TenantRunner
): ImportService {
  return {
    async createImport(ctx, input) {
      return runner(ctx, async (db) => {
        const inserted = await db.query<ImportDbRow>(IMPORT_INSERT_SQL, [
          ctx.orgId,
          input.importId,
          ctx.userId,
          input.rowCount,
          input.batchCount,
        ]);
        const rowNos = Array.from(
          { length: input.rowCount },
          (_, index) => index + 1
        );
        await db.query(IMPORT_INSERT_ROWS_SQL, [
          ctx.orgId,
          input.importId,
          rowNos,
        ]);
        return toImportRecord(inserted.rows[0]);
      });
    },

    async getImport(ctx, importId) {
      return runner(ctx, async (db) => {
        const result = await db.query<ImportDbRow>(IMPORT_SELECT_SQL, [
          ctx.orgId,
          importId,
        ]);
        return result.rows[0] ? toImportRecord(result.rows[0]) : null;
      });
    },

    async getRows(ctx, importId, rowNos) {
      return runner(ctx, (db) => queryRows(db, ctx, importId, rowNos));
    },

    async markRowDone(ctx, importId, rowNo, orderId) {
      return runner(ctx, async (db) => {
        const result = await db.query(IMPORT_ROW_MARK_DONE_SQL, [
          ctx.orgId,
          importId,
          rowNo,
          orderId,
        ]);
        return result.rowCount > 0;
      });
    },

    async markRowFailed(ctx, importId, rowNo, reason) {
      return runner(ctx, async (db) => {
        const result = await db.query(IMPORT_ROW_MARK_FAILED_SQL, [
          ctx.orgId,
          importId,
          rowNo,
          trimImportReason(reason),
        ]);
        return result.rowCount > 0;
      });
    },

    async markRowsFailed(ctx, importId, rowNos, reason) {
      if (rowNos.length === 0) return 0;
      return runner(ctx, async (db) => {
        const result = await db.query(IMPORT_ROWS_MARK_FAILED_SQL, [
          ctx.orgId,
          importId,
          rowNos,
          trimImportReason(reason),
        ]);
        return result.rowCount;
      });
    },

    async refuseImport(ctx, importId, reason) {
      const safeReason = trimImportReason(reason);
      return runner(ctx, async (db) => {
        const refused = await db.query(IMPORT_REFUSE_SQL, [
          ctx.orgId,
          importId,
          safeReason,
        ]);
        await db.query(IMPORT_REFUSE_ROWS_SQL, [
          ctx.orgId,
          importId,
          safeReason,
        ]);
        return refused.rowCount > 0;
      });
    },

    async finalizeImport(ctx, importId) {
      return runner(ctx, async (db) => {
        const result = await db.query(IMPORT_FINALIZE_SQL, [
          ctx.orgId,
          importId,
        ]);
        return result.rowCount > 0;
      });
    },

    async getStatus(ctx, importId) {
      return runner(ctx, async (db) => {
        const imported = await db.query<ImportDbRow>(
          IMPORT_SELECT_FOR_USER_SQL,
          [ctx.orgId, importId, ctx.userId]
        );
        const row = imported.rows[0];
        if (!row) return null;

        const countsResult = await db.query<{
          total: number;
          done: number;
          failed: number;
          pending: number;
        }>(IMPORT_COUNTS_SQL, [ctx.orgId, importId]);
        const counts = countsResult.rows[0] ?? {
          total: 0,
          done: 0,
          failed: 0,
          pending: 0,
        };

        const failedResult = await db.query<{
          row_no: number;
          reason: string | null;
        }>(IMPORT_FAILED_ROWS_SQL, [
          ctx.orgId,
          importId,
          MAX_FAILED_ROWS_SHOWN,
        ]);
        const summaryResult = await db.query<{
          reason: string;
          count: number;
        }>(IMPORT_FAILED_SUMMARY_SQL, [
          ctx.orgId,
          importId,
          MAX_FAILED_SUMMARY_GROUPS,
        ]);

        return {
          importId: row.import_id,
          status: row.status as ImportStatus,
          reason: row.reason,
          finished: row.status !== "processing",
          total: Number(counts.total),
          done: Number(counts.done),
          failed: Number(counts.failed),
          pending: Number(counts.pending),
          failedRows: failedResult.rows.map((failed) => ({
            rowNo: Number(failed.row_no),
            reason: failed.reason ?? "Unknown error",
          })),
          failedSummary: summaryResult.rows.map((group) => ({
            reason: group.reason,
            count: Number(group.count),
          })),
        };
      });
    },
  };
}

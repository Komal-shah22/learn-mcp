import { createPostgresSalesService, type SalesService } from "./sales-service";
import { createTenantRunner, type HyperdriveEnv } from "./db";
import {
  IMPORT_BATCH_SIZE,
  IMPORT_DLQ_REASON,
  IMPORT_RETRY_DELAY_SECONDS,
  MAX_IMPORT_ROWS,
  ORDER_IMPORT_DLQ_QUEUE_NAME,
  ORDER_IMPORT_QUEUE_NAME,
  createPostgresImportService,
  importOrderId,
  trimImportReason,
  validateImportRow,
  type ImportService,
  type OrderImportMessage,
} from "./import-service";
import {
  isAdminRole,
  recheckTenantEnvelope,
  resolveTenantRouting,
  type TenantContext,
} from "./tenant";

/**
 * Queue consumer for bulk order imports.
 *
 * Error policy:
 *   - Bad CSV row, missing customer/product, or ownership refusal: permanent.
 *     Record the failed row (or refuse the import), ack the message, keep going.
 *   - Postgres data/integrity errors for one row (SQLSTATE class 22 or 23):
 *     permanent for that row only. Mark that row failed with a safe reason and
 *     continue the batch.
 *   - Connection errors, deadlocks/serialization failures, timeouts, resource
 *     limits and unexpected errors: retry the whole message. Everything the
 *     retry touches is idempotent (deterministic order ID from import ID + row
 *     number, and rows already done/failed are skipped), so retrying is safe.
 *   - A malformed message with no trustworthy tenant/import identifiers is
 *     dropped (ack) and logged; it can never be matched to an import.
 *   - Repeated failures exhaust the consumer's `max_retries` and Cloudflare
 *     moves the message to the dead-letter queue, whose consumer marks its
 *     rows failed so the import can finish.
 */

export interface ImportQueueServices {
  imports: ImportService;
  sales: SalesService;
}

export interface ImportQueueEnv extends HyperdriveEnv {
  AUTH_DB: D1Database;
}

export function createImportQueueServices(env: ImportQueueEnv): ImportQueueServices {
  const runner = createTenantRunner(env);
  return {
    imports: createPostgresImportService(runner),
    sales: createPostgresSalesService(runner),
  };
}

function logQueueFailure(scope: string, err: unknown): void {
  const code =
    err && typeof err === "object" && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  console.error(
    `${scope}: error code=${typeof code === "string" ? code : err instanceof Error ? err.name : "unknown"}`
  );
}

function pgCode(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

/**
 * SQLSTATE classes 22 (data exception) and 23 (integrity constraint) are
 * permanent for one CSV row. Everything else thrown while writing an order is
 * treated as infrastructure/unexpected and retries the message.
 */
export function isPermanentRowDbError(err: unknown): boolean {
  const code = pgCode(err);
  return code !== null && (code.startsWith("22") || code.startsWith("23"));
}

function rowDbFailureReason(rowNo: number, err: unknown): string {
  const code = pgCode(err);
  return trimImportReason(
    code
      ? `Database rejected row ${rowNo} (code ${code}).`
      : `Database rejected row ${rowNo}.`
  );
}

function nonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength
  );
}

/** Shape check for a queue message. Returns null for anything untrustworthy. */
export function parseImportMessage(body: unknown): OrderImportMessage | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;

  const envelope = value.envelope;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return null;
  }
  const env = envelope as Record<string, unknown>;
  if (
    !nonEmptyString(env.orgId, 128) ||
    !nonEmptyString(env.userId, 128) ||
    !nonEmptyString(env.requestId, 256)
  ) {
    return null;
  }

  if (
    !nonEmptyString(value.importId, 64) ||
    !/^[A-Za-z0-9._-]+$/.test(value.importId)
  ) {
    return null;
  }
  if (
    typeof value.batchNo !== "number" ||
    !Number.isInteger(value.batchNo) ||
    value.batchNo < 1 ||
    value.batchNo > 20
  ) {
    return null;
  }
  if (
    !Array.isArray(value.rows) ||
    value.rows.length === 0 ||
    value.rows.length > IMPORT_BATCH_SIZE
  ) {
    return null;
  }

  const rows: OrderImportMessage["rows"] = [];
  for (const rawRow of value.rows) {
    if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
      return null;
    }
    const row = rawRow as Record<string, unknown>;
    if (
      typeof row.rowNo !== "number" ||
      !Number.isInteger(row.rowNo) ||
      row.rowNo < 1 ||
      row.rowNo > MAX_IMPORT_ROWS
    ) {
      return null;
    }
    if (
      !Array.isArray(row.fields) ||
      row.fields.length > 20 ||
      !row.fields.every(
        (field): field is string => typeof field === "string" && field.length <= 4096
      )
    ) {
      return null;
    }
    rows.push({ rowNo: row.rowNo, fields: [...row.fields] });
  }

  return {
    envelope: {
      orgId: env.orgId,
      userId: env.userId,
      requestId: env.requestId,
    },
    importId: value.importId,
    batchNo: value.batchNo,
    rows,
  };
}

function routingContext(
  routing: Awaited<ReturnType<typeof resolveTenantRouting>>,
  userId: string
): TenantContext | null {
  if (!routing) return null;
  return {
    orgId: routing.orgId,
    orgName: routing.orgName,
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
    userId,
    // Not an authorization: this context is used only to read the import
    // record and to write a refusal after the real re-check has failed.
    role: "none",
  };
}

function refusalReasonForActor(actor: TenantContext | null): string {
  if (!actor) {
    return "Import refused: the user who started it is no longer a member of this company.";
  }
  return `Import refused: the user who started it is no longer a company admin (current role: ${actor.role}).`;
}

/**
 * Processes one queue message. Throws only for retryable infrastructure or
 * unexpected failures; permanent row/authority problems are recorded and
 * resolved with a normal return (the caller acks the message).
 */
export async function processOrderImportMessage(
  body: unknown,
  env: ImportQueueEnv,
  services: ImportQueueServices
): Promise<"processed" | "refused" | "ignored"> {
  const message = parseImportMessage(body);
  if (!message) {
    console.error("order import message malformed: dropped");
    return "ignored";
  }

  const routing = await resolveTenantRouting(
    env.AUTH_DB,
    message.envelope.orgId
  );
  const routeCtx = routingContext(routing, message.envelope.userId);
  if (!routeCtx) {
    console.error("order import message for unknown company: dropped");
    return "ignored";
  }

  // The import must exist for the envelope's company AND have been started by
  // the envelope's user. A forged envelope cannot touch another user's import.
  const record = await services.imports.getImport(routeCtx, message.importId);
  if (!record || record.createdBy !== message.envelope.userId) {
    console.error("order import message does not match an import for its user: dropped");
    return "ignored";
  }

  const uniqueRowNos = [...new Set(message.rows.map((row) => row.rowNo))];
  const actor = await recheckTenantEnvelope(env.AUTH_DB, message.envelope);

  if (!actor || !isAdminRole(actor.role)) {
    const authorityReason = refusalReasonForActor(actor);
    const reason =
      record.status === "refused" && record.reason
        ? record.reason
        : authorityReason;
    await services.imports.refuseImport(routeCtx, message.importId, reason);
    return "refused";
  }

  if (record.status === "refused") {
    await services.imports.markRowsFailed(
      actor,
      message.importId,
      uniqueRowNos,
      record.reason ?? "Import was refused."
    );
    return "refused";
  }

  const existingRows = await services.imports.getRows(
    actor,
    message.importId,
    uniqueRowNos
  );
  const rowStates = new Map(existingRows.map((row) => [row.rowNo, row]));
  const seen = new Set<number>();

  for (const row of message.rows) {
    if (seen.has(row.rowNo)) continue;
    seen.add(row.rowNo);

    // Only rows that belong to this import can be processed. Already
    // done/failed rows are skipped, which makes duplicate delivery harmless.
    const state = rowStates.get(row.rowNo);
    if (!state || state.status !== "pending") continue;

    const validation = validateImportRow(row.fields);
    if (!validation.ok) {
      await services.imports.markRowFailed(
        actor,
        message.importId,
        row.rowNo,
        validation.reason
      );
      continue;
    }

    const input = validation.value;
    let created: Awaited<ReturnType<SalesService["createOrder"]>>;
    try {
      created = await services.sales.createOrder(actor, {
        orderId: importOrderId(message.importId, row.rowNo),
        orderDate: input.orderDate,
        status: input.status,
        customerId: input.customerId,
        items: [{ productId: input.productId, quantity: input.quantity }],
      });
    } catch (err) {
      if (isPermanentRowDbError(err)) {
        console.error(
          `org:${actor.orgId} order import row: postgres error code=${pgCode(err) ?? "unknown"}`
        );
        await services.imports.markRowFailed(
          actor,
          message.importId,
          row.rowNo,
          rowDbFailureReason(row.rowNo, err)
        );
        continue;
      }
      // Transient or unexpected: retry the whole message. The deterministic
      // order ID and row status make the retry idempotent.
      throw err;
    }

    if (!created.ok) {
      const reason =
        created.reason === "customer_not_found"
          ? "Customer not found in this company."
          : "Product not found in this company.";
      await services.imports.markRowFailed(
        actor,
        message.importId,
        row.rowNo,
        reason
      );
      continue;
    }

    // The order is saved. If this status write fails, the message retries;
    // createOrder then returns the same saved order (same deterministic ID).
    await services.imports.markRowDone(
      actor,
      message.importId,
      row.rowNo,
      created.order.orderId
    );
  }

  await services.imports.finalizeImport(actor, message.importId);
  return "processed";
}

/**
 * DLQ consumer: never writes orders. It marks this message's still-pending
 * rows failed with the dead-letter reason (or the existing refusal reason) and
 * finalizes the import once nothing is pending.
 */
export async function processDlqImportMessage(
  body: unknown,
  env: ImportQueueEnv,
  services: ImportQueueServices
): Promise<"marked" | "refused" | "ignored"> {
  const message = parseImportMessage(body);
  if (!message) {
    console.error("order import DLQ message malformed: dropped");
    return "ignored";
  }

  const routing = await resolveTenantRouting(
    env.AUTH_DB,
    message.envelope.orgId
  );
  const routeCtx = routingContext(routing, message.envelope.userId);
  if (!routeCtx) {
    console.error("order import DLQ message for unknown company: dropped");
    return "ignored";
  }

  const record = await services.imports.getImport(routeCtx, message.importId);
  if (!record || record.createdBy !== message.envelope.userId) {
    console.error("order import DLQ message does not match an import for its user: dropped");
    return "ignored";
  }

  const uniqueRowNos = [...new Set(message.rows.map((row) => row.rowNo))];
  const actor = await recheckTenantEnvelope(env.AUTH_DB, message.envelope);
  if (!actor || !isAdminRole(actor.role)) {
    const authorityReason = refusalReasonForActor(actor);
    const reason =
      record.status === "refused" && record.reason
        ? record.reason
        : authorityReason;
    await services.imports.refuseImport(routeCtx, message.importId, reason);
    return "refused";
  }

  const reason =
    record.status === "refused" && record.reason
      ? record.reason
      : IMPORT_DLQ_REASON;
  await services.imports.markRowsFailed(
    actor,
    message.importId,
    uniqueRowNos,
    reason
  );
  await services.imports.finalizeImport(actor, message.importId);
  return "marked";
}

/**
 * Entry point called by the Worker's `queue()` handler. The same Worker is the
 * consumer for both the main import queue and its dead-letter queue, told
 * apart by `batch.queue` from wrangler.jsonc.
 */
export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  env: ImportQueueEnv,
  services?: ImportQueueServices
): Promise<void> {
  const resolved = services ?? createImportQueueServices(env);
  if (batch.queue === ORDER_IMPORT_QUEUE_NAME) {
    await handleOrderImportsBatch(batch, env, resolved);
    return;
  }
  if (batch.queue === ORDER_IMPORT_DLQ_QUEUE_NAME) {
    await handleOrderImportsDlqBatch(batch, env, resolved);
    return;
  }
  logQueueFailure(`unknown queue ${batch.queue}`, new Error("unknown queue"));
  batch.retryAll({ delaySeconds: IMPORT_RETRY_DELAY_SECONDS });
}

export async function handleOrderImportsBatch(
  batch: MessageBatch<unknown>,
  env: ImportQueueEnv,
  services: ImportQueueServices
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await processOrderImportMessage(message.body, env, services);
      message.ack();
    } catch (err) {
      logQueueFailure(`${batch.queue} retry`, err);
      message.retry({ delaySeconds: IMPORT_RETRY_DELAY_SECONDS });
    }
  }
}

export async function handleOrderImportsDlqBatch(
  batch: MessageBatch<unknown>,
  env: ImportQueueEnv,
  services: ImportQueueServices
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await processDlqImportMessage(message.body, env, services);
      message.ack();
    } catch (err) {
      logQueueFailure(`${batch.queue} dlq retry`, err);
      message.retry({ delaySeconds: IMPORT_RETRY_DELAY_SECONDS });
    }
  }
}

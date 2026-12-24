/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createD1DirectoryService } from "../../src/directory-service";
import { createTestEmbedder } from "../../src/embedding";
import {
  IMPORT_BATCH_SIZE,
  IMPORT_DLQ_REASON,
  IMPORT_HEADER,
  ImportInputError,
  MAX_FAILED_ROWS_SHOWN,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_ROWS,
  ORDER_IMPORT_DLQ_QUEUE_NAME,
  ORDER_IMPORT_QUEUE_NAME,
  buildImportMessages,
  importOrderId,
  importStatusText,
  newImportId,
  parseCsvRows,
  parseImportCsv,
  validateImportRow,
  type ImportStatusReport,
  type OrderImportMessage,
} from "../../src/import-service";
import {
  createMultiTenantSalesServer,
  type ServerDeps,
} from "../../src/index";
import {
  handleQueueBatch,
  isPermanentRowDbError,
  processDlqImportMessage,
  processOrderImportMessage,
  type ImportQueueEnv,
  type ImportQueueServices,
} from "../../src/order-imports";
import { createRetrievalService } from "../../src/retrieval-service";
import { createPostgresSettingsService } from "../../src/settings-service";
import {
  resolveTenantContext,
  type TenantContext,
} from "../../src/tenant";
import {
  FakeImportStore,
  FakeQueueProducer,
  FakeSalesStore,
  createFakePlaybookService,
  createFakeSettingsRunner,
  MemoryKv,
} from "../../test/fakes";
import { FakeRetrievalStore } from "../../test/retrieval-fakes";
import {
  mcpCall,
  removeMembership,
  seedMembership,
  seedOrganization,
  seedTenant,
  seedUser,
  tenantContext,
  testUserState,
  toolText,
  uniqueId,
} from "./helpers";

const HEADER = IMPORT_HEADER.join(",");

function csvOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\n");
}

function validRow(
  overrides: Partial<{
    customerId: string;
    productId: string;
    quantity: string;
    orderDate: string;
    status: string;
  }> = {}
): string {
  return [
    overrides.customerId ?? "cust-1",
    overrides.productId ?? "prod-1",
    overrides.quantity ?? "2",
    overrides.orderDate ?? "2025-12-01",
    overrides.status ?? "paid",
  ].join(",");
}

function validRows(count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    validRow({ quantity: String((index % 5) + 1) })
  );
}

function makeServer(
  ctx: TenantContext,
  store: FakeSalesStore,
  importStore: FakeImportStore,
  producer: FakeQueueProducer
) {
  const settings = createPostgresSettingsService(
    createFakeSettingsRunner(store),
    new MemoryKv().asKvNamespace()
  );
  const playbook = createFakePlaybookService(store);
  const retrieval = createRetrievalService(
    new FakeRetrievalStore(createTestEmbedder()).runner,
    createTestEmbedder(),
    { minSimilarity: 0.1 }
  );
  const deps: ServerDeps = {
    ctx,
    authDb: env.AUTH_DB,
    sales: store.createSalesService(),
    settings,
    playbook,
    directory: createD1DirectoryService(env.AUTH_DB, "https://example.com"),
    retrieval,
    userState: testUserState(ctx),
    imports: importStore.createFakeImportService(),
    orderImports: producer,
  };
  return createMultiTenantSalesServer(deps);
}

async function callTool(
  server: ReturnType<typeof makeServer>,
  name: string,
  args: Record<string, unknown> = {}
) {
  const response = await mcpCall(server, "tools/call", {
    name,
    arguments: args,
  });
  return {
    isError: response.result?.isError === true,
    text: toolText(response),
    structured: response.result?.structuredContent as
      | Record<string, unknown>
      | undefined,
  };
}

function newWorld(prefix: string) {
  const ctx = tenantContext({
    orgId: uniqueId(`${prefix}-org`),
    userId: uniqueId(`${prefix}-user`),
  });
  const store = new FakeSalesStore();
  store.addCustomer(ctx, "cust-1", "Karachi Foods", "Karachi");
  store.addProduct(ctx, "prod-1", "Basmati Rice 5kg", 2400);
  const importStore = new FakeImportStore();
  const producer = new FakeQueueProducer();
  return { ctx, store, importStore, producer };
}

const queueEnv = { AUTH_DB: env.AUTH_DB } as unknown as ImportQueueEnv;

interface QueueWorld {
  orgId: string;
  userId: string;
  ctx: TenantContext;
  store: FakeSalesStore;
  importStore: FakeImportStore;
  services: ImportQueueServices;
}

async function queueWorld(
  prefix: string,
  role = "admin",
  emailSuffix = ""
): Promise<QueueWorld> {
  const orgId = uniqueId(`${prefix}-org`);
  const userId = uniqueId(`${prefix}-user`);
  const email = `${userId}${emailSuffix}@example.com`;
  await seedUser(userId, email);
  await seedOrganization(orgId, `Company ${orgId}`);
  await seedMembership(orgId, userId, role);
  await seedTenant(orgId, "shared");

  const ctx = tenantContext({ orgId, userId, role });
  const store = new FakeSalesStore();
  store.addCustomer(ctx, "cust-1", "Karachi Foods", "Karachi");
  store.addProduct(ctx, "prod-1", "Basmati Rice 5kg", 2400);
  const importStore = new FakeImportStore();
  return {
    orgId,
    userId,
    ctx,
    store,
    importStore,
    services: {
      imports: importStore.createFakeImportService(),
      sales: store.createSalesService(),
    },
  };
}

async function startImport(
  ctx: TenantContext,
  importStore: FakeImportStore,
  csv: string
): Promise<{ importId: string; messages: OrderImportMessage[] }> {
  const importId = newImportId();
  const dataRows = parseImportCsv(csv).dataRows;
  const messages = buildImportMessages(ctx, importId, dataRows);
  await importStore.createFakeImportService().createImport(ctx, {
    importId,
    rowCount: dataRows.length,
    batchCount: messages.length,
  });
  return { importId, messages };
}

function makeBatch(queueName: string, messages: OrderImportMessage[]) {
  return createMessageBatch<unknown>(
    queueName,
    messages.map((body, index) => ({
      id: `msg-${index + 1}`,
      timestamp: new Date(),
      attempts: 1,
      body,
    }))
  );
}

describe("CSV import parsing and validation", () => {
  it("reads quoted fields, escaped quotes, CRLF endings, BOM and blank lines", () => {
    const rows = parseCsvRows(
      '\uFEFFcustomer_id,product_id\r\n"cust,1","prod ""x"""\r\n\r\n"multi\nline",last'
    );
    expect(rows).toEqual([
      ["customer_id", "product_id"],
      ["cust,1", 'prod "x"'],
      ["multi\nline", "last"],
    ]);
    expect(() => parseCsvRows('"unterminated')).toThrow(ImportInputError);
  });

  it("requires the exact header, at least one data row and the size limits", () => {
    expect(parseImportCsv(csvOf(validRow())).dataRows).toEqual([
      ["cust-1", "prod-1", "2", "2025-12-01", "paid"],
    ]);
    expect(
      parseImportCsv(`\uFEFF ${HEADER} \r\n${validRow()}`).dataRows
    ).toHaveLength(1);

    expect(() => parseImportCsv("")).toThrow(/CSV is empty/);
    expect(() => parseImportCsv("customer_id,product_id\ncust-1,prod-1")).toThrow(
      /CSV header must be exactly/
    );
    expect(() => parseImportCsv(`${HEADER},extra\n${validRow()}`)).toThrow(
      /CSV header must be exactly/
    );
    expect(() => parseImportCsv(HEADER)).toThrow(/no data rows/);

    // 70,000 two-byte characters stay under the 131072-character Zod bound
    // but exceed the 131072-byte CSV limit.
    const multibyte = "é".repeat(70_000);
    expect(multibyte.length).toBeLessThan(MAX_IMPORT_CSV_BYTES);
    expect(() => parseImportCsv(multibyte)).toThrow(/CSV is too large/);
  });

  it("accepts 1000 data rows and rejects 1001", () => {
    const thousand = csvOf(...validRows(MAX_IMPORT_ROWS));
    expect(parseImportCsv(thousand).dataRows).toHaveLength(MAX_IMPORT_ROWS);

    const tooMany = csvOf(...validRows(MAX_IMPORT_ROWS + 1));
    expect(() => parseImportCsv(tooMany)).toThrow(
      new RegExp(`limit is ${MAX_IMPORT_ROWS}`)
    );
  });

  it("validates each row's IDs, whole-number quantity, real date and status", () => {
    const ok = validateImportRow(validRow().split(","));
    expect(ok).toEqual({
      ok: true,
      value: {
        customerId: "cust-1",
        productId: "prod-1",
        quantity: 2,
        orderDate: "2025-12-01",
        status: "paid",
      },
    });
    expect(
      validateImportRow(["cust-1", "prod-1", "1", "2025-12-01", "cancelled"])
    ).toMatchObject({ ok: true, value: { status: "cancelled" } });

    expect(validateImportRow(["a", "b", "1", "2025-12-01"])).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Expected 5 columns"),
    });
    expect(validateImportRow(validRow({ customerId: "" }).split(","))).toMatchObject(
      { ok: false, reason: "Missing customer_id." }
    );
    expect(validateImportRow(validRow({ customerId: "x".repeat(65) }).split(","))).toMatchObject(
      { ok: false, reason: expect.stringContaining("longer than 64") }
    );
    expect(validateImportRow(validRow({ productId: "" }).split(","))).toMatchObject(
      { ok: false, reason: "Missing product_id." }
    );
    for (const quantity of ["0", "-1", "1.5", "abc", "1000001", "99999999999999999999"]) {
      expect(
        validateImportRow(validRow({ quantity }).split(",")),
        `quantity ${quantity}`
      ).toMatchObject({ ok: false, reason: expect.stringContaining("quantity") });
    }
    expect(
      validateImportRow(validRow({ orderDate: "2026-02-30" }).split(","))
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("real calendar date"),
    });
    expect(
      validateImportRow(validRow({ orderDate: "01/12/2025" }).split(","))
    ).toMatchObject({ ok: false, reason: expect.stringContaining("YYYY-MM-DD") });
    expect(validateImportRow(validRow({ status: "shipped" }).split(","))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("paid, pending, cancelled"),
    });
  });
});

describe("import message building", () => {
  it("splits rows into batches of 50, numbers rows continuously and envelopes each message", () => {
    const ctx = tenantContext({
      orgId: uniqueId("batch-org"),
      userId: uniqueId("batch-user"),
    });
    const importId = newImportId();
    const dataRows = parseImportCsv(csvOf(...validRows(120))).dataRows;
    const messages = buildImportMessages(ctx, importId, dataRows);

    expect(messages).toHaveLength(3);
    expect(messages.map((message) => message.rows.length)).toEqual([50, 50, 20]);
    expect(messages.map((message) => message.batchNo)).toEqual([1, 2, 3]);
    expect(messages.map((message) => message.importId)).toEqual([
      importId,
      importId,
      importId,
    ]);
    expect(messages.flatMap((message) => message.rows.map((row) => row.rowNo))).toEqual(
      Array.from({ length: 120 }, (_, index) => index + 1)
    );
    for (const message of messages) {
      expect(message.envelope).toEqual({
        orgId: ctx.orgId,
        userId: ctx.userId,
        requestId: importId,
      });
      expect(message.rows.every((row) => row.fields.length === 5)).toBe(true);
    }
  });

  it("derives a stable per-row order ID from the import ID and row number", () => {
    const a = importOrderId("imp-abc123", 1);
    expect(a).toBe(importOrderId("imp-abc123", 1));
    expect(a).not.toBe(importOrderId("imp-abc123", 2));
    expect(a).not.toBe(importOrderId("imp-other", 1));
    expect(a.length).toBeLessThanOrEqual(64);
  });

  it("summarizes many failed rows instead of printing them all", () => {
    const report: ImportStatusReport = {
      importId: "imp-summary",
      status: "completed",
      reason: null,
      finished: true,
      total: 30,
      done: 5,
      failed: 25,
      pending: 0,
      failedRows: Array.from({ length: MAX_FAILED_ROWS_SHOWN }, (_, index) => ({
        rowNo: index + 1,
        reason: "Customer not found in this company.",
      })),
      failedSummary: [
        { reason: "Customer not found in this company.", count: 20 },
        { reason: "Missing product_id.", count: 5 },
      ],
    };
    const text = importStatusText(report);
    expect(text).toContain("finished=yes (status: completed)");
    expect(text).toContain("Rows: 30 total, 5 done, 25 failed, 0 pending.");
    expect(text).toContain("Failed rows (first 10 of 25):");
    expect(text).toContain("Failure summary (top reasons):");
    expect(text).toContain("- 20 x Customer not found in this company.");
    expect(text).toContain("- 5 x Missing product_id.");
    expect(text.split("\n").filter((line) => line.startsWith("- row "))).toHaveLength(
      MAX_FAILED_ROWS_SHOWN
    );
  });
});

describe("bulk_import_orders and get_import_status tools", () => {
  it("advertises the right annotations and no tenant-ID inputs", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-surface");
    const server = makeServer(ctx, store, importStore, producer);
    const response = await mcpCall(server, "tools/list");
    const tools = response.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const bulk = byName.get("bulk_import_orders");
    expect(bulk?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(Object.keys(bulk?.inputSchema?.properties ?? {})).toEqual(["csv"]);
    expect(bulk?.inputSchema?.required).toEqual(["csv"]);

    const status = byName.get("get_import_status");
    expect(status?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(Object.keys(status?.inputSchema?.properties ?? {})).toEqual([
      "importId",
    ]);
    expect(status?.inputSchema?.required).toEqual(["importId"]);

    const names = tools.map((tool) => tool.name);
    expect(names).toContain("bulk_import_orders");
    expect(names).toContain("get_import_status");
    expect(names).toHaveLength(20);
  });

  it("lets an admin start an import and answers before any order is written", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-start");
    const server = makeServer(ctx, store, importStore, producer);

    const result = await callTool(server, "bulk_import_orders", {
      csv: csvOf(...validRows(51)),
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("51 row(s)");
    expect(result.text).toContain("2 batches of up to 50 rows");
    expect(result.text).toContain("not saved yet");
    expect(result.text).toContain("get_import_status");

    const structured = result.structured as {
      importId: string;
      status: string;
      rowCount: number;
      batchCount: number;
    };
    expect(structured.importId).toMatch(/^imp-/);
    expect(structured).toMatchObject({
      status: "processing",
      rowCount: 51,
      batchCount: 2,
    });
    expect(result.text).toContain(structured.importId);

    // The background has not run yet: the import and its rows exist, and the
    // batches (50 + 1 rows) are on the queue, but no order is saved.
    expect(store.ordersFor(ctx)).toHaveLength(0);
    const imports = importStore.importsFor(ctx);
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      importId: structured.importId,
      createdBy: ctx.userId,
      rowCount: 51,
      batchCount: 2,
      status: "processing",
    });
    expect(importStore.rowsFor(ctx, structured.importId)).toHaveLength(51);
    expect(
      importStore
        .rowsFor(ctx, structured.importId)
        .every((row) => row.status === "pending")
    ).toBe(true);

    expect(producer.sent).toHaveLength(2);
    expect(producer.sent.map((message) => message.rows.length)).toEqual([50, 1]);
    expect(producer.sent[0].envelope).toEqual({
      orgId: ctx.orgId,
      userId: ctx.userId,
      requestId: structured.importId,
    });
    expect(producer.sent[1].rows[0].rowNo).toBe(51);
  });

  it("allows owners but refuses members before creating anything", async () => {
    const member = newWorld("import-member");
    const memberServer = makeServer(
      tenantContext({ ...member.ctx, role: "member" }),
      member.store,
      member.importStore,
      member.producer
    );
    const refused = await callTool(memberServer, "bulk_import_orders", {
      csv: csvOf(validRow()),
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Forbidden (403)");
    expect(refused.text).toContain("only company admins");
    expect(member.importStore.allImports()).toHaveLength(0);
    expect(member.producer.sent).toHaveLength(0);

    const owner = newWorld("import-owner");
    const ownerCtx = tenantContext({ ...owner.ctx, role: "owner" });
    const ownerServer = makeServer(
      ownerCtx,
      owner.store,
      owner.importStore,
      owner.producer
    );
    const accepted = await callTool(ownerServer, "bulk_import_orders", {
      csv: csvOf(validRow()),
    });
    expect(accepted.isError).toBe(false);
    expect(owner.importStore.allImports()).toHaveLength(1);
    expect(owner.producer.sent).toHaveLength(1);
  });

  it("rejects bad headers, empty or oversized CSVs and too many rows without recording an import", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-invalid");
    const server = makeServer(ctx, store, importStore, producer);

    const cases: Array<[string, RegExp]> = [
      ["customer_id,product_id\ncust-1,prod-1", /CSV header must be exactly/],
      [HEADER, /no data rows/],
      [csvOf(...validRows(MAX_IMPORT_ROWS + 1)), /limit is 1000/],
      ["é".repeat(70_000), /CSV is too large/],
    ];
    for (const [csv, pattern] of cases) {
      const result = await callTool(server, "bulk_import_orders", { csv });
      expect(result.isError, String(pattern)).toBe(true);
      expect(result.text).toMatch(pattern);
    }

    expect(importStore.allImports()).toHaveLength(0);
    expect(producer.sent).toHaveLength(0);
    expect(store.ordersFor(ctx)).toHaveLength(0);
  });

  it("counts bulk_import_orders toward the per-user write limit", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-limit");
    const server = makeServer(ctx, store, importStore, producer);

    for (let i = 0; i < 20; i++) {
      const allowed = await callTool(server, "bulk_import_orders", {
        csv: csvOf(validRow()),
      });
      expect(allowed.isError).toBe(false);
    }
    const limited = await callTool(server, "bulk_import_orders", {
      csv: csvOf(validRow()),
    });
    expect(limited.isError).toBe(true);
    expect(limited.text).toContain(
      "Rate limit reached: at most 20 write tool calls per user per minute"
    );
    expect(importStore.allImports()).toHaveLength(20);
    expect(producer.sent).toHaveLength(20);
  });

  it("refuses the import and reports an error if the batches cannot be queued", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-queue-fail");
    producer.failNextSend = true;
    const server = makeServer(ctx, store, importStore, producer);

    const result = await callTool(server, "bulk_import_orders", {
      csv: csvOf(validRow(), validRow()),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("could not queue the import batches");

    const imports = importStore.importsFor(ctx);
    expect(imports).toHaveLength(1);
    expect(imports[0].status).toBe("refused");
    expect(imports[0].reason).toContain("could not be queued");
    expect(imports[0].finishedAt).not.toBeNull();
    expect(
      importStore.rowsFor(ctx, imports[0].importId).every(
        (row) => row.status === "failed" && row.reason === imports[0].reason
      )
    ).toBe(true);
    expect(producer.sent).toHaveLength(0);
    expect(store.ordersFor(ctx)).toHaveLength(0);
  });

  it("reports failed rows with reasons, summarizes many failures, and is scoped to the importer and company", async () => {
    const orgId = uniqueId("import-status-org");
    const userId = uniqueId("import-status-user");
    const otherUserId = uniqueId("import-status-other");
    const ctx = tenantContext({ orgId, userId });
    const otherUserCtx = tenantContext({ orgId, userId: otherUserId });
    const otherOrgCtx = tenantContext({
      orgId: uniqueId("import-status-org-b"),
      userId,
    });

    await seedUser(userId, `${userId}@example.com`);
    await seedOrganization(orgId, `Company ${orgId}`);
    await seedMembership(orgId, userId, "admin");
    await seedTenant(orgId, "shared");

    const store = new FakeSalesStore();
    store.addCustomer(ctx, "cust-1", "Karachi Foods");
    store.addProduct(ctx, "prod-1", "Basmati Rice 5kg", 2400);
    const importStore = new FakeImportStore();
    const services: ImportQueueServices = {
      imports: importStore.createFakeImportService(),
      sales: store.createSalesService(),
    };

    // 12 bad rows (quantity 0) and 3 good rows in one message.
    const rows = [
      ...Array.from({ length: 12 }, () => validRow({ quantity: "0" })),
      ...validRows(3),
    ];
    const { importId, messages } = await startImport(ctx, importStore, csvOf(...rows));
    const outcome = await processOrderImportMessage(
      messages[0],
      queueEnv,
      services
    );
    expect(outcome).toBe("processed");

    const server = makeServer(ctx, store, importStore, new FakeQueueProducer());
    const report = await callTool(server, "get_import_status", { importId });
    expect(report.isError).toBe(false);
    expect(report.text).toContain(
      `Import ${importId}: finished=yes (status: completed).`
    );
    expect(report.text).toContain("Rows: 15 total, 3 done, 12 failed, 0 pending.");
    expect(report.text).toContain("Failed rows (first 10 of 12):");
    expect(report.text).toContain(
      "- 12 x quantity must be a whole number between 1 and 1000000."
    );
    expect(report.text).toContain("- row 1: quantity must be a whole number");
    expect(report.text).not.toContain("- row 11:");

    const structured = report.structured as {
      import: {
        importId: string;
        status: string;
        finished: boolean;
        total: number;
        done: number;
        failed: number;
        pending: number;
        failedRows: Array<{ rowNo: number; reason: string }>;
        failedSummary: Array<{ reason: string; count: number }>;
      };
    };
    expect(structured.import).toMatchObject({
      importId,
      status: "completed",
      finished: true,
      total: 15,
      done: 3,
      failed: 12,
      pending: 0,
    });
    expect(structured.import.failedRows).toHaveLength(MAX_FAILED_ROWS_SHOWN);
    expect(structured.import.failedSummary).toEqual([
      {
        reason: "quantity must be a whole number between 1 and 1000000.",
        count: 12,
      },
    ]);

    // Another user in the same company, and the same user in another company,
    // cannot read this import.
    for (const otherServer of [
      makeServer(otherUserCtx, store, importStore, new FakeQueueProducer()),
      makeServer(otherOrgCtx, store, importStore, new FakeQueueProducer()),
    ]) {
      const hidden = await callTool(otherServer, "get_import_status", {
        importId,
      });
      expect(hidden.isError).toBe(true);
      expect(hidden.text).toContain("was not found for your account");
      expect(hidden.text).not.toContain("Rows: 15");
      expect(hidden.structured).toBeUndefined();
    }

    const unknown = await callTool(server, "get_import_status", {
      importId: "imp-does-not-exist",
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("was not found for your account");
  });

  it("reports a still-running import and a refused import with its reason", async () => {
    const { ctx, store, importStore, producer } = newWorld("import-refused");
    const server = makeServer(ctx, store, importStore, producer);
    const { importId } = await startImport(
      ctx,
      importStore,
      csvOf(validRow(), validRow())
    );

    const running = await callTool(server, "get_import_status", { importId });
    expect(running.isError).toBe(false);
    expect(running.text).toContain("finished=no (status: processing)");
    expect(running.text).toContain("Rows: 2 total, 0 done, 0 failed, 2 pending.");

    await importStore
      .createFakeImportService()
      .refuseImport(
        ctx,
        importId,
        "Import refused: the user who started it is no longer a member of this company."
      );
    const refused = await callTool(server, "get_import_status", { importId });
    expect(refused.isError).toBe(false);
    expect(refused.text).toContain("finished=yes (status: refused)");
    expect(refused.text).toContain(
      "Reason: Import refused: the user who started it is no longer a member of this company."
    );
    expect(refused.text).toContain("Rows: 2 total, 0 done, 2 failed, 0 pending.");
  });
});

describe("order import queue consumer", () => {
  it("writes valid rows through the tenant router, records failed rows, and finishes the import", async () => {
    const world = await queueWorld("consumer-ok");
    const csv = csvOf(
      validRow({ quantity: "2", orderDate: "2025-12-01", status: "paid" }),
      validRow({ quantity: "3", orderDate: "2025-11-15", status: "pending" }),
      validRow({ quantity: "0" }),
      validRow({ customerId: "cust-missing" }),
      validRow({ productId: "prod-missing" }),
      validRow({ orderDate: "2026-02-30" }),
      "cust-1,prod-1,1,2025-12-01",
      validRow({ status: "shipped" })
    );
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csv
    );
    expect(messages).toHaveLength(1);

    const outcome = await processOrderImportMessage(
      messages[0],
      queueEnv,
      world.services
    );
    expect(outcome).toBe("processed");

    const orders = world.store.ordersFor(world.ctx);
    expect(orders).toHaveLength(2);
    expect(orders.map((order) => order.orderId).sort()).toEqual(
      [importOrderId(importId, 1), importOrderId(importId, 2)].sort()
    );
    const first = orders.find((order) => order.orderId === importOrderId(importId, 1));
    expect(first).toMatchObject({
      orderDate: "2025-12-01",
      status: "paid",
      customerId: "cust-1",
      items: [{ productId: "prod-1", quantity: 2, unitPriceCents: 2400 }],
    });
    const second = orders.find((order) => order.orderId === importOrderId(importId, 2));
    expect(second).toMatchObject({
      orderDate: "2025-11-15",
      status: "pending",
      items: [{ productId: "prod-1", quantity: 3, unitPriceCents: 2400 }],
    });

    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.map((row) => row.status)).toEqual([
      "done",
      "done",
      "failed",
      "failed",
      "failed",
      "failed",
      "failed",
      "failed",
    ]);
    expect(rows[0].orderId).toBe(importOrderId(importId, 1));
    expect(rows[2].reason).toContain("quantity must be a whole number");
    expect(rows[3].reason).toBe("Customer not found in this company.");
    expect(rows[4].reason).toBe("Product not found in this company.");
    expect(rows[5].reason).toContain("real calendar date");
    expect(rows[6].reason).toContain("Expected 5 columns");
    expect(rows[7].reason).toContain("paid, pending, cancelled");

    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("completed");
    expect(record.finishedAt).not.toBeNull();

    const report = await world.services.imports.getStatus(world.ctx, importId);
    expect(report).toMatchObject({
      finished: true,
      status: "completed",
      total: 8,
      done: 2,
      failed: 6,
      pending: 0,
    });
  });

  it("acknowledges every message in a batch, including duplicates, without writing duplicates", async () => {
    const world = await queueWorld("consumer-dup");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(3))
    );
    const body = messages[0];

    // First delivery saves 3 orders.
    const firstBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [body]);
    await handleQueueBatch(firstBatch, queueEnv, world.services);
    const firstResult = await getQueueResult(firstBatch, createExecutionContext());
    expect(firstResult.explicitAcks).toEqual(["msg-1"]);
    expect(firstResult.retryMessages).toEqual([]);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(3);

    // At-least-once delivery: the same message arrives again (and in the same
    // batch, twice). Already done rows are skipped; no duplicate orders.
    const duplicateBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [body, body]);
    await handleQueueBatch(duplicateBatch, queueEnv, world.services);
    const duplicateResult = await getQueueResult(
      duplicateBatch,
      createExecutionContext()
    );
    expect(duplicateResult.explicitAcks).toEqual(["msg-1", "msg-2"]);
    expect(duplicateResult.retryMessages).toEqual([]);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(3);

    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.every((row) => row.status === "done")).toBe(true);
    expect(rows.map((row) => row.orderId)).toEqual(
      [1, 2, 3].map((rowNo) => importOrderId(importId, rowNo))
    );
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("completed");
  });

  it("reuses the already-saved order when a retry happens after the order committed but the row stayed pending", async () => {
    const world = await queueWorld("consumer-crash");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(
        validRow({ quantity: "2", orderDate: "2025-10-01", status: "paid" }),
        validRow({ quantity: "1", orderDate: "2025-10-02", status: "pending" })
      )
    );

    // Simulate a crash after Neon saved row 1's order but before import_rows
    // was marked done: the order exists with the deterministic ID, the row is
    // still pending.
    const saved = await world.services.sales.createOrder(world.ctx, {
      orderId: importOrderId(importId, 1),
      orderDate: "2025-10-01",
      status: "paid",
      customerId: "cust-1",
      items: [{ productId: "prod-1", quantity: 2 }],
    });
    expect(saved.ok).toBe(true);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(1);
    expect(world.importStore.rowsFor(world.ctx, importId)[0].status).toBe("pending");

    const outcome = await processOrderImportMessage(
      messages[0],
      queueEnv,
      world.services
    );
    expect(outcome).toBe("processed");

    // The retry found the existing order for row 1 instead of inserting a
    // duplicate, and created only row 2's order.
    expect(world.store.ordersFor(world.ctx)).toHaveLength(2);
    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.map((row) => row.status)).toEqual(["done", "done"]);
    expect(rows[0].orderId).toBe(importOrderId(importId, 1));
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("completed");
  });

  it("retries a transient failure instead of acking it, then succeeds with no duplicate", async () => {
    const world = await queueWorld("consumer-retry");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(2))
    );
    const body = messages[0];

    let failOnce = true;
    const flaky: ImportQueueServices = {
      imports: world.services.imports,
      sales: {
        ...world.services.sales,
        async createOrder(ctx, input) {
          if (failOnce) {
            failOnce = false;
            throw Object.assign(new Error("connection lost"), { code: "08006" });
          }
          return world.services.sales.createOrder(ctx, input);
        },
      },
    };

    const firstBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [body]);
    await handleQueueBatch(firstBatch, queueEnv, flaky);
    const firstResult = await getQueueResult(firstBatch, createExecutionContext());
    expect(firstResult.retryMessages).toEqual([{ msgId: "msg-1" }]);
    expect(firstResult.explicitAcks).toEqual([]);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(0);

    const retryBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [body]);
    await handleQueueBatch(retryBatch, queueEnv, world.services);
    const retryResult = await getQueueResult(retryBatch, createExecutionContext());
    expect(retryResult.explicitAcks).toEqual(["msg-1"]);
    expect(retryResult.retryMessages).toEqual([]);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(2);
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("completed");
    expect(
      world.importStore.rowsFor(world.ctx, importId).every((row) => row.status === "done")
    ).toBe(true);
  });

  it("retries safely when the order saved but marking the row done failed transiently", async () => {
    const world = await queueWorld("consumer-done-fail");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(validRow())
    );

    let failOnce = true;
    const flakyImports = {
      ...world.services.imports,
      async markRowDone(
        ctx: TenantContext,
        id: string,
        rowNo: number,
        orderId: string
      ) {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error("socket closed"), { code: "08006" });
        }
        return world.services.imports.markRowDone(ctx, id, rowNo, orderId);
      },
    };

    await expect(
      processOrderImportMessage(messages[0], queueEnv, {
        imports: flakyImports,
        sales: world.services.sales,
      })
    ).rejects.toThrow(/socket closed/);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(1);
    expect(world.importStore.rowsFor(world.ctx, importId)[0].status).toBe("pending");

    const outcome = await processOrderImportMessage(
      messages[0],
      queueEnv,
      world.services
    );
    expect(outcome).toBe("processed");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(1);
    expect(world.importStore.rowsFor(world.ctx, importId)[0].status).toBe("done");
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("completed");
  });

  it("classifies Postgres row errors as permanent and connection/lock errors as retryable", async () => {
    expect(isPermanentRowDbError({ code: "23505" })).toBe(true);
    expect(isPermanentRowDbError({ code: "23503" })).toBe(true);
    expect(isPermanentRowDbError({ code: "22P02" })).toBe(true);
    expect(isPermanentRowDbError({ code: "08006" })).toBe(false);
    expect(isPermanentRowDbError({ code: "40001" })).toBe(false);
    expect(isPermanentRowDbError({ code: "40P01" })).toBe(false);
    expect(isPermanentRowDbError(new Error("unknown"))).toBe(false);
    expect(isPermanentRowDbError(null)).toBe(false);

    const world = await queueWorld("consumer-db-error");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(validRow(), validRow({ productId: "prod-db-fail" }), validRow())
    );

    const rejecting: ImportQueueServices = {
      imports: world.services.imports,
      sales: {
        ...world.services.sales,
        async createOrder(ctx, input) {
          if (input.items[0]?.productId === "prod-db-fail") {
            throw Object.assign(new Error("duplicate key value"), {
              code: "23505",
            });
          }
          return world.services.sales.createOrder(ctx, input);
        },
      },
    };

    await expect(
      processOrderImportMessage(messages[0], queueEnv, rejecting)
    ).resolves.toBe("processed");

    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.map((row) => row.status)).toEqual(["done", "failed", "done"]);
    expect(rows[1].reason).toBe("Database rejected row 2 (code 23505).");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(2);
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("completed");
  });
});

describe("runtime authority re-check during an import", () => {
  it("refuses the remaining batches when the user is removed mid-import", async () => {
    const world = await queueWorld("authority-remove");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(120))
    );
    expect(messages).toHaveLength(3);

    const firstBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [messages[0]]);
    await handleQueueBatch(firstBatch, queueEnv, world.services);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(50);

    // The admin who started the import is removed from the company while the
    // other batches are still waiting in the queue.
    await removeMembership(world.orgId, world.userId);

    const secondBatch = makeBatch(ORDER_IMPORT_QUEUE_NAME, [messages[1]]);
    await handleQueueBatch(secondBatch, queueEnv, world.services);
    const secondResult = await getQueueResult(secondBatch, createExecutionContext());
    expect(secondResult.explicitAcks).toEqual(["msg-1"]);
    expect(secondResult.retryMessages).toEqual([]);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(50);

    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("refused");
    expect(record.reason).toContain("no longer a member of this company");
    expect(record.finishedAt).not.toBeNull();

    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.slice(0, 50).every((row) => row.status === "done")).toBe(true);
    expect(rows.slice(50).every((row) => row.status === "failed")).toBe(true);
    expect(
      rows
        .slice(50)
        .every((row) => row.reason === record.reason)
    ).toBe(true);

    // A third batch that arrives after the refusal is refused too, keeping the
    // original reason and writing nothing.
    await expect(
      processOrderImportMessage(messages[2], queueEnv, world.services)
    ).resolves.toBe("refused");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(50);
    expect(world.importStore.importsFor(world.ctx)[0].reason).toBe(record.reason);

    const status = await world.services.imports.getStatus(world.ctx, importId);
    expect(status).toMatchObject({
      status: "refused",
      finished: true,
      total: 120,
      done: 50,
      failed: 70,
      pending: 0,
    });
    expect(status?.reason).toBe(record.reason);
  });

  it("refuses remaining batches when the admin is demoted to member mid-import", async () => {
    const world = await queueWorld("authority-demote");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(60))
    );
    await expect(
      processOrderImportMessage(messages[0], queueEnv, world.services)
    ).resolves.toBe("processed");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(50);

    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?"
    )
      .bind(world.orgId, world.userId)
      .run();

    await expect(
      processOrderImportMessage(messages[1], queueEnv, world.services)
    ).resolves.toBe("refused");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(50);

    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("refused");
    expect(record.reason).toContain("no longer a company admin (current role: member)");
    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.slice(0, 50).every((row) => row.status === "done")).toBe(true);
    expect(rows.slice(50).every((row) => row.status === "failed")).toBe(true);
  });

  it("ignores forged or cross-tenant envelopes and malformed messages without writing", async () => {
    const worldA = await queueWorld("envelope-a");
    const worldB = await queueWorld("envelope-b");
    // Another admin in company A who did not start the import.
    const otherAdminId = uniqueId("envelope-other-admin");
    await seedUser(otherAdminId, `${otherAdminId}@example.com`);
    await seedMembership(worldA.orgId, otherAdminId, "admin");

    worldB.store.addCustomer(worldB.ctx, "cust-b", "B Company Customer");
    worldB.store.addProduct(worldB.ctx, "prod-b", "B Company Product", 999);

    const { importId, messages } = await startImport(
      worldA.ctx,
      worldA.importStore,
      csvOf(validRow())
    );
    const original = messages[0];

    // Envelope pointing at another company: the import does not exist there.
    const forgedOrg: OrderImportMessage = {
      ...original,
      envelope: { ...original.envelope, orgId: worldB.orgId },
    };
    await expect(
      processOrderImportMessage(forgedOrg, queueEnv, worldA.services)
    ).resolves.toBe("ignored");
    expect(worldA.store.ordersFor(worldB.ctx)).toHaveLength(0);
    expect(worldA.store.allOrders()).toHaveLength(0);

    // Envelope naming another user in the same company: that user did not
    // start this import.
    const forgedUser: OrderImportMessage = {
      ...original,
      envelope: { ...original.envelope, userId: otherAdminId },
    };
    await expect(
      processOrderImportMessage(forgedUser, queueEnv, worldA.services)
    ).resolves.toBe("ignored");

    // Unknown company.
    const unknownOrg: OrderImportMessage = {
      ...original,
      envelope: {
        orgId: uniqueId("no-such-org"),
        userId: worldA.userId,
        requestId: importId,
      },
    };
    await expect(
      processOrderImportMessage(unknownOrg, queueEnv, worldA.services)
    ).resolves.toBe("ignored");

    for (const malformed of [
      null,
      {},
      { ...original, rows: [] },
      { ...original, importId: "../bad id" },
      { ...original, envelope: { orgId: worldA.orgId } },
      { ...original, rows: [{ rowNo: 1, fields: [1, 2, 3, 4, 5] }] },
    ]) {
      await expect(
        processOrderImportMessage(malformed, queueEnv, worldA.services)
      ).resolves.toBe("ignored");
    }

    expect(worldA.store.allOrders()).toHaveLength(0);
    const record = worldA.importStore.importsFor(worldA.ctx)[0];
    expect(record.status).toBe("processing");
    expect(
      worldA.importStore
        .rowsFor(worldA.ctx, importId)
        .every((row) => row.status === "pending")
    ).toBe(true);

    // A legitimate message still works afterwards.
    await expect(
      processOrderImportMessage(original, queueEnv, worldA.services)
    ).resolves.toBe("processed");
    expect(worldA.store.ordersFor(worldA.ctx)).toHaveLength(1);
    expect(worldB.store.ordersFor(worldB.ctx)).toHaveLength(0);
  });

  it("fails rows that reference another company's customer or product", async () => {
    const worldA = await queueWorld("cross-ref-a");
    const worldB = await queueWorld("cross-ref-b");
    worldB.store.addCustomer(worldB.ctx, "cust-secret-b", "Secret B Customer");
    worldB.store.addProduct(worldB.ctx, "prod-secret-b", "Secret B Product", 500);

    const { importId, messages } = await startImport(
      worldA.ctx,
      worldA.importStore,
      csvOf(
        validRow({ customerId: "cust-secret-b" }),
        validRow({ productId: "prod-secret-b" })
      )
    );
    await expect(
      processOrderImportMessage(messages[0], queueEnv, worldA.services)
    ).resolves.toBe("processed");

    const rows = worldA.importStore.rowsFor(worldA.ctx, importId);
    expect(rows.map((row) => row.status)).toEqual(["failed", "failed"]);
    expect(rows[0].reason).toBe("Customer not found in this company.");
    expect(rows[1].reason).toBe("Product not found in this company.");
    expect(worldA.store.ordersFor(worldA.ctx)).toHaveLength(0);
    expect(worldB.store.ordersFor(worldB.ctx)).toHaveLength(0);
  });
});

describe("dead-letter queue consumer", () => {
  it("marks the dead-lettered rows failed so the import can finish, without writing orders", async () => {
    const world = await queueWorld("dlq");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(60))
    );
    expect(messages).toHaveLength(2);

    // Batch 1 exhausted its retries and was moved to the DLQ.
    const dlqFirst = makeBatch(ORDER_IMPORT_DLQ_QUEUE_NAME, [messages[0]]);
    await handleQueueBatch(dlqFirst, queueEnv, world.services);
    const firstResult = await getQueueResult(dlqFirst, createExecutionContext());
    expect(firstResult.explicitAcks).toEqual(["msg-1"]);
    expect(firstResult.retryMessages).toEqual([]);

    let rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.slice(0, 50).every((row) => row.status === "failed")).toBe(true);
    expect(rows.slice(0, 50).every((row) => row.reason === IMPORT_DLQ_REASON)).toBe(true);
    expect(rows.slice(50).every((row) => row.status === "pending")).toBe(true);
    expect(world.importStore.importsFor(world.ctx)[0].status).toBe("processing");
    expect(world.store.ordersFor(world.ctx)).toHaveLength(0);

    // Batch 2 is dead-lettered too: now nothing is pending, so it finishes.
    const dlqSecond = makeBatch(ORDER_IMPORT_DLQ_QUEUE_NAME, [messages[1]]);
    await handleQueueBatch(dlqSecond, queueEnv, world.services);
    rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.every((row) => row.status === "failed")).toBe(true);
    expect(rows.every((row) => row.reason === IMPORT_DLQ_REASON)).toBe(true);

    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("completed");
    expect(record.finishedAt).not.toBeNull();
    expect(world.store.ordersFor(world.ctx)).toHaveLength(0);

    const report = await world.services.imports.getStatus(world.ctx, importId);
    expect(report).toMatchObject({
      status: "completed",
      finished: true,
      total: 60,
      done: 0,
      failed: 60,
      pending: 0,
    });
    expect(report?.failedSummary).toEqual([
      { reason: IMPORT_DLQ_REASON, count: 60 },
    ]);
  });

  it("refuses the import if the user lost authority before the DLQ message arrived", async () => {
    const world = await queueWorld("dlq-refused");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(...validRows(3))
    );
    await removeMembership(world.orgId, world.userId);

    const batch = makeBatch(ORDER_IMPORT_DLQ_QUEUE_NAME, [messages[0]]);
    await handleQueueBatch(batch, queueEnv, world.services);
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.explicitAcks).toEqual(["msg-1"]);

    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("refused");
    expect(record.reason).toContain("no longer a member of this company");
    const rows = world.importStore.rowsFor(world.ctx, importId);
    expect(rows.every((row) => row.status === "failed")).toBe(true);
    expect(rows.every((row) => row.reason === record.reason)).toBe(true);
    expect(world.store.ordersFor(world.ctx)).toHaveLength(0);
  });

  it("ignores malformed DLQ messages and preserves an existing refusal reason", async () => {
    const world = await queueWorld("dlq-malformed");
    const { importId, messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(validRow())
    );
    await expect(
      processDlqImportMessage({ nope: true }, queueEnv, world.services)
    ).resolves.toBe("ignored");

    const refusal = "Import refused: the user who started it is no longer a member of this company.";
    await world.services.imports.refuseImport(world.ctx, importId, refusal);
    await expect(
      processDlqImportMessage(messages[0], queueEnv, world.services)
    ).resolves.toBe("marked");
    const record = world.importStore.importsFor(world.ctx)[0];
    expect(record.status).toBe("refused");
    expect(record.reason).toBe(refusal);
    expect(
      world.importStore
        .rowsFor(world.ctx, importId)
        .every((row) => row.status === "failed" && row.reason === refusal)
    ).toBe(true);
  });

  it("retries messages sent to an unknown queue instead of dropping them", async () => {
    const world = await queueWorld("unknown-queue");
    const batch = createMessageBatch<unknown>("some-other-queue", [
      { id: "msg-1", timestamp: new Date(), attempts: 1, body: {} },
    ]);
    await handleQueueBatch(batch, queueEnv, world.services);
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.retryBatch.retry).toBe(true);
    expect(result.explicitAcks).toEqual([]);
  });
});

describe("queue consumer tenant re-check integration", () => {
  it("resolves the same tenant from D1 as the tool did and exposes no cross-company orders", async () => {
    const world = await queueWorld("recheck");
    const resolved = await resolveTenantContext(
      env.AUTH_DB,
      world.userId,
      world.orgId
    );
    expect(resolved).toMatchObject({
      orgId: world.orgId,
      userId: world.userId,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    const { messages } = await startImport(
      world.ctx,
      world.importStore,
      csvOf(validRow())
    );
    await processOrderImportMessage(messages[0], queueEnv, world.services);

    const otherCompany = await queueWorld("recheck-other");
    expect(otherCompany.store.allOrders()).toHaveLength(0);
    expect(world.store.ordersFor(resolved!)).toHaveLength(1);
  });
});

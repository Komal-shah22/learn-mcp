import type { TenantDb, TenantRunner } from "../src/db";
import type {
  CreatedOrder,
  CreateOrderInput,
  CreateOrderResult,
  ListOrdersInput,
  OrderDetail,
  OrderPage,
  OrderSummary,
  SalesService,
  SalesSummary,
} from "../src/sales-service";
import type { CompanySettings, SettingsService } from "../src/settings-service";
import { createPostgresSettingsService } from "../src/settings-service";
import type { CompanyPlaybook, PlaybookService } from "../src/playbook-service";
import { createPostgresPlaybookService } from "../src/playbook-service";
import type { TenantContext } from "../src/tenant";
import { tenantKey } from "../src/tenant";
import type { SummaryGroupBy, SummaryRow } from "../src/sales-queries";
import type {
  CreateImportInput,
  ImportQueueProducer,
  ImportRecord,
  ImportRowRecord,
  ImportRowStatus,
  ImportService,
  ImportStatus,
  ImportStatusReport,
  OrderImportMessage,
} from "../src/import-service";
import {
  MAX_FAILED_ROWS_SHOWN,
  MAX_FAILED_SUMMARY_GROUPS,
} from "../src/import-service";

/**
 * In-memory stand-ins for the Neon data layer, used only by tests.
 *
 * The fake store keeps a separate bucket per ${tier}:${orgId}, which mirrors
 * what the router plus row-level security provide in production: a tenant can
 * only ever read rows in its own bucket. `unsafeSelectAll` deliberately models a
 * query whose WHERE clause was removed; it still sees only the session tenant,
 * which is the RLS guarantee the cross-tenant suite checks.
 */

interface FakeCustomer {
  orgId: string;
  tier: string;
  customerId: string;
  name: string;
  city: string;
}

interface FakeProduct {
  orgId: string;
  tier: string;
  productId: string;
  name: string;
  priceCents: number;
}

interface FakeOrderItem {
  productId: string;
  quantity: number;
  unitPriceCents: number;
}

interface FakeOrder {
  orgId: string;
  tier: string;
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  items: FakeOrderItem[];
}

function bucketKey(ctx: TenantContext): string {
  return `${ctx.tier}:${ctx.orgId}`;
}

function orderTotal(order: FakeOrder): number {
  return Number(
    (
      order.items.reduce(
        (sum, item) => sum + item.quantity * item.unitPriceCents,
        0
      ) / 100
    ).toFixed(2)
  );
}

function toSummary(order: FakeOrder): OrderSummary {
  return {
    order_id: order.orderId,
    order_date: order.orderDate,
    status: order.status,
    customer_id: order.customerId,
    customer_name: order.customerName,
    total: orderTotal(order),
  };
}

export class FakeSalesStore {
  private customers: FakeCustomer[] = [];
  private products: FakeProduct[] = [];
  private orders: FakeOrder[] = [];
  readonly settings = new Map<string, CompanySettings>();
  readonly playbooks = new Map<string, CompanyPlaybook>();

  addCustomer(ctx: TenantContext, customerId: string, name = customerId, city = "Test City") {
    this.customers.push({
      orgId: ctx.orgId,
      tier: ctx.tier,
      customerId,
      name,
      city,
    });
  }

  addProduct(
    ctx: TenantContext,
    productId: string,
    name = productId,
    priceCents = 1000
  ) {
    this.products.push({
      orgId: ctx.orgId,
      tier: ctx.tier,
      productId,
      name,
      priceCents,
    });
  }

  addOrder(
    ctx: TenantContext,
    order: {
      orderId: string;
      orderDate: string;
      status: string;
      customerId: string;
      items: Array<{ productId: string; quantity: number; unitPriceCents: number }>;
    }
  ) {
    const customer = this.customers.find(
      (c) =>
        c.orgId === ctx.orgId &&
        c.tier === ctx.tier &&
        c.customerId === order.customerId
    );
    this.orders.push({
      orgId: ctx.orgId,
      tier: ctx.tier,
      orderId: order.orderId,
      orderDate: order.orderDate,
      status: order.status,
      customerId: order.customerId,
      customerName: customer?.name ?? order.customerId,
      items: order.items,
    });
  }

  setSettings(ctx: TenantContext, settings: CompanySettings) {
    this.settings.set(ctx.orgId, settings);
  }

  setPlaybook(ctx: TenantContext, playbook: CompanyPlaybook) {
    this.playbooks.set(ctx.orgId, playbook);
  }

  ordersFor(ctx: TenantContext): FakeOrder[] {
    const key = bucketKey(ctx);
    return this.orders.filter((order) => `${order.tier}:${order.orgId}` === key);
  }

  allOrders(): FakeOrder[] {
    return this.orders;
  }

  /** Simulates a query with its WHERE clause removed, under RLS. */
  unsafeSelectAll(ctx: TenantContext): FakeOrder[] {
    return this.ordersFor(ctx);
  }

  createSalesService(): SalesService {
    const self = this;

    return {
      async listOrders(ctx, input: ListOrdersInput): Promise<OrderPage> {
        let rows = self.ordersFor(ctx);

        if (input.startDate) {
          rows = rows.filter((o) => o.orderDate >= input.startDate!);
        }
        if (input.endDate) {
          rows = rows.filter((o) => o.orderDate <= input.endDate!);
        }
        if (input.customerId) {
          rows = rows.filter((o) => o.customerId === input.customerId);
        }
        if (input.productId) {
          rows = rows.filter((o) =>
            o.items.some((item) => item.productId === input.productId)
          );
        }
        if (input.status) {
          rows = rows.filter((o) => o.status === input.status);
        }
        if (input.cursor) {
          const cursor = input.cursor;
          rows = rows.filter(
            (o) =>
              o.orderDate < cursor.date ||
              (o.orderDate === cursor.date && o.orderId < cursor.id)
          );
        }

        rows = [...rows].sort((a, b) =>
          a.orderDate === b.orderDate
            ? b.orderId.localeCompare(a.orderId)
            : b.orderDate.localeCompare(a.orderDate)
        );

        const hasMore = rows.length > input.limit;
        const page = hasMore ? rows.slice(0, input.limit) : rows;
        const last = page.at(-1);
        return {
          orders: page.map(toSummary),
          hasMore,
          nextCursor:
            hasMore && last ? `${last.orderDate}|${last.orderId}` : null,
        };
      },

      async getSalesSummary(
        ctx,
        input: { groupBy: SummaryGroupBy; limit: number }
      ): Promise<SalesSummary> {
        const liveOrders = self
          .ordersFor(ctx)
          .filter((order) => order.status !== "cancelled");
        let rows: SummaryRow[] = [];

        if (input.groupBy === "month") {
          const groups = new Map<
            string,
            { orderIds: Set<string>; cents: number }
          >();
          for (const order of liveOrders) {
            const label = order.orderDate.slice(0, 7);
            const group = groups.get(label) ?? {
              orderIds: new Set<string>(),
              cents: 0,
            };
            group.orderIds.add(order.orderId);
            group.cents += order.items.reduce(
              (sum, item) => sum + item.quantity * item.unitPriceCents,
              0
            );
            groups.set(label, group);
          }
          rows = [...groups.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([label, group]) => ({
              label,
              order_count: group.orderIds.size,
              revenue: Number((group.cents / 100).toFixed(2)),
            }));
        } else if (input.groupBy === "product") {
          const groups = new Map<
            string,
            { units: number; cents: number }
          >();
          for (const order of liveOrders) {
            for (const item of order.items) {
              const group = groups.get(item.productId) ?? { units: 0, cents: 0 };
              group.units += item.quantity;
              group.cents += item.quantity * item.unitPriceCents;
              groups.set(item.productId, group);
            }
          }
          rows = [...groups.entries()]
            .map(([id, group]) => ({
              id,
              label: id,
              units_sold: group.units,
              revenue: Number((group.cents / 100).toFixed(2)),
            }))
            .sort((a, b) => Number(b.revenue) - Number(a.revenue));
        } else {
          const groups = new Map<
            string,
            { city: string; orderIds: Set<string>; cents: number }
          >();
          for (const order of liveOrders) {
            const group = groups.get(order.customerId) ?? {
              city:
                self.customers.find(
                  (c) =>
                    c.orgId === order.orgId &&
                    c.tier === order.tier &&
                    c.customerId === order.customerId
                )?.city ?? "",
              orderIds: new Set<string>(),
              cents: 0,
            };
            group.orderIds.add(order.orderId);
            group.cents += order.items.reduce(
              (sum, item) => sum + item.quantity * item.unitPriceCents,
              0
            );
            groups.set(order.customerId, group);
          }
          rows = [...groups.entries()]
            .map(([id, group]) => ({
              id,
              label: id,
              city: group.city,
              order_count: group.orderIds.size,
              revenue: Number((group.cents / 100).toFixed(2)),
            }))
            .sort((a, b) => Number(b.revenue) - Number(a.revenue));
        }

        return {
          groupBy: input.groupBy,
          description: `Fake ${input.groupBy} summary.`,
          rows: rows.slice(0, input.limit),
        };
      },

      async createOrder(
        ctx,
        input: CreateOrderInput
      ): Promise<CreateOrderResult> {
        const existingOrder = input.orderId
          ? self.ordersFor(ctx).find((order) => order.orderId === input.orderId)
          : undefined;
        if (existingOrder) {
          return {
            ok: true,
            order: {
              orderId: existingOrder.orderId,
              orderDate: existingOrder.orderDate,
              status: existingOrder.status,
              customerId: existingOrder.customerId,
              customerName: existingOrder.customerName,
              total: orderTotal(existingOrder),
              items: existingOrder.items.map((item, index) => {
                const product = self.products.find(
                  (p) =>
                    p.orgId === ctx.orgId &&
                    p.tier === ctx.tier &&
                    p.productId === item.productId
                );
                return {
                  lineNo: index + 1,
                  productId: item.productId,
                  productName: product?.name ?? item.productId,
                  quantity: item.quantity,
                  unitPriceCents: item.unitPriceCents,
                };
              }),
            },
          };
        }

        const customer = self.customers.find(
          (c) =>
            c.orgId === ctx.orgId &&
            c.tier === ctx.tier &&
            c.customerId === input.customerId
        );
        if (!customer) {
          return { ok: false, reason: "customer_not_found" };
        }

        const resolvedItems: CreatedOrder["items"] = [];
        let totalCents = 0;
        for (let index = 0; index < input.items.length; index++) {
          const item = input.items[index];
          const product = self.products.find(
            (p) =>
              p.orgId === ctx.orgId &&
              p.tier === ctx.tier &&
              p.productId === item.productId
          );
          if (!product) {
            return { ok: false, reason: "product_not_found" };
          }
          resolvedItems.push({
            lineNo: index + 1,
            productId: product.productId,
            productName: product.name,
            quantity: item.quantity,
            unitPriceCents: product.priceCents,
          });
          totalCents += item.quantity * product.priceCents;
        }

        const orderId =
          input.orderId ?? `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const orderDate =
          input.orderDate ?? new Date().toISOString().slice(0, 10);
        self.addOrder(ctx, {
          orderId,
          orderDate,
          status: input.status,
          customerId: customer.customerId,
          items: input.items.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            unitPriceCents:
              self.products.find(
                (p) =>
                  p.orgId === ctx.orgId &&
                  p.tier === ctx.tier &&
                  p.productId === item.productId
              )?.priceCents ?? 0,
          })),
        });

        return {
          ok: true,
          order: {
            orderId,
            orderDate,
            status: input.status,
            customerId: customer.customerId,
            customerName: customer.name,
            total: Number((totalCents / 100).toFixed(2)),
            items: resolvedItems,
          },
        };
      },

      async getOrderFormOptions(ctx) {
        const customers = self.customers
          .filter((c) => c.orgId === ctx.orgId && c.tier === ctx.tier)
          .map((c) => ({ id: c.customerId, name: c.name, city: c.city }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
          .slice(0, 100);
        const products = self.products
          .filter((p) => p.orgId === ctx.orgId && p.tier === ctx.tier)
          .map((p) => ({ id: p.productId, name: p.name, priceCents: p.priceCents }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
          .slice(0, 100);
        return { customers, products };
      },

      async getOrder(
        ctx,
        orderId: string
      ): Promise<OrderDetail | null> {
        const order = self
          .ordersFor(ctx)
          .find((candidate) => candidate.orderId === orderId);
        if (!order) return null;
        return {
          ...toSummary(order),
          items: order.items.map((item, index) => ({
            line_no: index + 1,
            product_id: item.productId,
            product_name:
              self.products.find(
                (p) =>
                  p.orgId === ctx.orgId &&
                  p.tier === ctx.tier &&
                  p.productId === item.productId
              )?.name ?? item.productId,
            quantity: item.quantity,
            unit_price_cents: item.unitPriceCents,
          })),
        };
      },
    };
  }
}

/** A tiny KV implementation with the three methods the settings cache uses. */
export class MemoryKv {
  private readonly values = new Map<string, string>();

  async get(key: string, type?: "text" | "json") {
    const value = this.values.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }

  async put(key: string, value: string) {
    this.values.set(key, value);
  }

  async delete(key: string) {
    this.values.delete(key);
  }

  has(key: string): boolean {
    return this.values.has(key);
  }

  asKvNamespace(): KVNamespace {
    // Only these three methods are used by the settings service.
    return this as unknown as KVNamespace;
  }
}

interface FakeSettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold_cents: number;
  updated_at: string;
  updated_by: string;
}

/** A TenantRunner that answers only the two settings statements. */
export function createFakeSettingsRunner(
  store: FakeSalesStore
): TenantRunner {
  return async (ctx, fn) => {
    const db: TenantDb = {
      async query<T>(sql: string, params?: readonly unknown[]) {
        if (sql.includes("FROM company_settings")) {
          const settings = store.settings.get(ctx.orgId);
          const rows: FakeSettingsRow[] = settings
            ? [
                {
                  currency: settings.currency,
                  fiscal_year_start_month: settings.fiscalYearStartMonth,
                  sales_threshold_cents: settings.salesThresholdCents,
                  updated_at: settings.updatedAt ?? new Date().toISOString(),
                  updated_by: settings.updatedBy ?? "seed",
                },
              ]
            : [];
          return { rows: rows as T[], rowCount: rows.length };
        }

        if (sql.includes("INSERT INTO company_settings")) {
          const args = (params ?? []) as unknown[];
          store.settings.set(ctx.orgId, {
            currency: String(args[1]),
            fiscalYearStartMonth: Number(args[2]),
            salesThresholdCents: Number(args[3]),
            updatedAt: new Date().toISOString(),
            updatedBy: String(args[4]),
          });
          return { rows: [] as T[], rowCount: 1 };
        }

        throw new Error("Fake settings runner received an unexpected statement.");
      },
    };
    return fn(db);
  };
}

export function createFakeSettingsService(
  store: FakeSalesStore
): SettingsService {
  const kv = new MemoryKv().asKvNamespace();
  return createPostgresSettingsService(createFakeSettingsRunner(store), kv);
}

export function settingsCacheKey(ctx: TenantContext): string {
  return tenantKey(ctx, "settings");
}

/** A TenantRunner that answers only the two playbook statements. */
export function createFakePlaybookRunner(store: FakeSalesStore): TenantRunner {
  return async (ctx, fn) => {
    const db: TenantDb = {
      async query<T>(sql: string, params?: readonly unknown[]) {
        if (sql.includes("FROM company_playbook")) {
          const playbook = store.playbooks.get(ctx.orgId);
          const rows = playbook
            ? [
                {
                  target_period: playbook.targetPeriod,
                  reporting_focus: playbook.reportingFocus,
                  narrative_prompt: playbook.narrativePrompt,
                  updated_at: playbook.updatedAt ?? new Date().toISOString(),
                  updated_by: playbook.updatedBy ?? "seed",
                },
              ]
            : [];
          return { rows: rows as T[], rowCount: rows.length };
        }

        if (sql.includes("INSERT INTO company_playbook")) {
          const args = (params ?? []) as unknown[];
          store.playbooks.set(ctx.orgId, {
            targetPeriod: String(args[1]),
            reportingFocus: String(args[2]),
            narrativePrompt: String(args[3]),
            updatedAt: new Date().toISOString(),
            updatedBy: String(args[4]),
          });
          return { rows: [] as T[], rowCount: 1 };
        }

        throw new Error("Fake playbook runner received an unexpected statement.");
      },
    };
    return fn(db);
  };
}

export function createFakePlaybookService(store: FakeSalesStore): PlaybookService {
  const kv = new MemoryKv().asKvNamespace();
  return createPostgresPlaybookService(createFakePlaybookRunner(store), kv);
}

export function playbookCacheKey(ctx: TenantContext): string {
  return tenantKey(ctx, "playbook");
}

// --- Bulk order import fakes (step 12) ---

interface FakeImportRow {
  rowNo: number;
  status: ImportRowStatus;
  orderId: string | null;
  reason: string | null;
}

interface FakeImport extends ImportRecord {
  bucket: string;
  rows: FakeImportRow[];
}

/**
 * In-memory stand-in for the imports/import_rows tables. Like FakeSalesStore,
 * it buckets rows by tier + company so a query that forgot org_id cannot leak
 * another company's import. Rows keep their pending/done/failed state so retry
 * and idempotency tests exercise the same contract as the Postgres service.
 */
export class FakeImportStore {
  private records: FakeImport[] = [];

  private bucket(ctx: TenantContext): string {
    return `${ctx.tier}:${ctx.orgId}`;
  }

  private find(ctx: TenantContext, importId: string): FakeImport | undefined {
    return this.records.find(
      (record) => record.bucket === this.bucket(ctx) && record.importId === importId
    );
  }

  private toRecord(record: FakeImport): ImportRecord {
    return {
      importId: record.importId,
      createdBy: record.createdBy,
      rowCount: record.rowCount,
      batchCount: record.batchCount,
      status: record.status,
      reason: record.reason,
      createdAt: record.createdAt,
      finishedAt: record.finishedAt,
    };
  }

  importsFor(ctx: TenantContext): ImportRecord[] {
    return this.records
      .filter((record) => record.bucket === this.bucket(ctx))
      .map((record) => this.toRecord(record));
  }

  rowsFor(ctx: TenantContext, importId: string): ImportRowRecord[] {
    const record = this.find(ctx, importId);
    if (!record) return [];
    return record.rows.map((row) => ({ ...row }));
  }

  allImports(): ImportRecord[] {
    return this.records.map((record) => this.toRecord(record));
  }

  createFakeImportService(): ImportService {
    const self = this;
    return {
      async createImport(
        ctx: TenantContext,
        input: CreateImportInput
      ): Promise<ImportRecord> {
        const now = new Date().toISOString();
        const record: FakeImport = {
          bucket: self.bucket(ctx),
          importId: input.importId,
          createdBy: ctx.userId,
          rowCount: input.rowCount,
          batchCount: input.batchCount,
          status: "processing" as ImportStatus,
          reason: null,
          createdAt: now,
          finishedAt: null,
          rows: Array.from({ length: input.rowCount }, (_, index) => ({
            rowNo: index + 1,
            status: "pending" as ImportRowStatus,
            orderId: null,
            reason: null,
          })),
        };
        self.records.push(record);
        return self.toRecord(record);
      },

      async getImport(ctx, importId) {
        const record = self.find(ctx, importId);
        return record ? self.toRecord(record) : null;
      },

      async getRows(ctx, importId, rowNos) {
        const record = self.find(ctx, importId);
        if (!record) return [];
        const wanted = new Set(rowNos);
        return record.rows
          .filter((row) => wanted.has(row.rowNo))
          .map((row) => ({ ...row }));
      },

      async markRowDone(ctx, importId, rowNo, orderId) {
        const row = self
          .find(ctx, importId)
          ?.rows.find((candidate) => candidate.rowNo === rowNo);
        if (!row || row.status !== "pending") return false;
        row.status = "done";
        row.orderId = orderId;
        row.reason = null;
        return true;
      },

      async markRowFailed(ctx, importId, rowNo, reason) {
        const row = self
          .find(ctx, importId)
          ?.rows.find((candidate) => candidate.rowNo === rowNo);
        if (!row || row.status !== "pending") return false;
        row.status = "failed";
        row.orderId = null;
        row.reason = reason;
        return true;
      },

      async markRowsFailed(ctx, importId, rowNos, reason) {
        const record = self.find(ctx, importId);
        if (!record) return 0;
        const wanted = new Set(rowNos);
        let count = 0;
        for (const row of record.rows) {
          if (wanted.has(row.rowNo) && row.status === "pending") {
            row.status = "failed";
            row.orderId = null;
            row.reason = reason;
            count += 1;
          }
        }
        return count;
      },

      async refuseImport(ctx, importId, reason) {
        const record = self.find(ctx, importId);
        if (!record) return false;
        const wasProcessing = record.status === "processing";
        if (wasProcessing) {
          record.status = "refused";
          record.reason = reason;
          record.finishedAt = new Date().toISOString();
        }
        for (const row of record.rows) {
          if (row.status === "pending") {
            row.status = "failed";
            row.orderId = null;
            row.reason = reason;
          }
        }
        return wasProcessing;
      },

      async finalizeImport(ctx, importId) {
        const record = self.find(ctx, importId);
        if (
          !record ||
          record.status !== "processing" ||
          record.rows.some((row) => row.status === "pending")
        ) {
          return false;
        }
        record.status = "completed";
        record.finishedAt = new Date().toISOString();
        return true;
      },

      async getStatus(ctx, importId): Promise<ImportStatusReport | null> {
        const record = self.find(ctx, importId);
        if (!record || record.createdBy !== ctx.userId) return null;

        const failed = record.rows.filter((row) => row.status === "failed");
        const groups = new Map<string, number>();
        for (const row of failed) {
          const reason = row.reason ?? "Unknown error";
          groups.set(reason, (groups.get(reason) ?? 0) + 1);
        }

        return {
          importId: record.importId,
          status: record.status,
          reason: record.reason,
          finished: record.status !== "processing",
          total: record.rows.length,
          done: record.rows.filter((row) => row.status === "done").length,
          failed: failed.length,
          pending: record.rows.filter((row) => row.status === "pending").length,
          failedRows: failed
            .sort((a, b) => a.rowNo - b.rowNo)
            .slice(0, MAX_FAILED_ROWS_SHOWN)
            .map((row) => ({
              rowNo: row.rowNo,
              reason: row.reason ?? "Unknown error",
            })),
          failedSummary: [...groups.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, MAX_FAILED_SUMMARY_GROUPS)
            .map(([reason, count]) => ({ reason, count })),
        };
      },
    };
  }
}

/** Captures queue messages sent by bulk_import_orders; can simulate a send failure. */
export class FakeQueueProducer implements ImportQueueProducer {
  readonly sent: OrderImportMessage[] = [];
  failNextSend = false;

  async sendBatch(messages: Iterable<{ body: OrderImportMessage }>) {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error("Fake queue is unavailable");
    }
    for (const message of messages) {
      this.sent.push(structuredClone(message.body));
    }
    return { success: true };
  }
}

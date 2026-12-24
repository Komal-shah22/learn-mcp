import type { TenantDb, TenantRunner } from "./db";
import type {
  OrderStatus,
  SummaryGroupBy,
  SummaryRow,
} from "./sales-queries";
import {
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  CREATE_ORDER_SELECT_CUSTOMER_SQL,
  CREATE_ORDER_SELECT_PRODUCTS_SQL,
  encodeCursor,
  GET_ORDER_ITEMS_SQL,
  GET_ORDER_SQL,
  LIST_ORDERS_SQL,
  ORDER_FORM_CUSTOMERS_SQL,
  ORDER_FORM_PRODUCTS_SQL,
  SUMMARY_QUERIES,
  type SummaryQuerySpec,
} from "./sales-queries";
import type { TenantContext } from "./tenant";
import type { OrderFormCustomer, OrderFormProduct } from "./widget-types";

export interface OrderSummary {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  total: number;
}

export interface OrderPage {
  orders: OrderSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ListOrdersInput {
  startDate?: string;
  endDate?: string;
  customerId?: string;
  productId?: string;
  status?: string;
  cursor?: { date: string; id: string } | null;
  limit: number;
}

export interface SalesSummary {
  groupBy: SummaryGroupBy;
  description: string;
  rows: SummaryRow[];
}

export interface OrderFormOptions {
  customers: OrderFormCustomer[];
  products: OrderFormProduct[];
}

export interface OrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  status: OrderStatus;
  items: OrderItemInput[];
  /**
   * Optional deterministic order ID (used by submit_draft so a retried
   * submission resolves to the same order, and by bulk imports so a retried
   * queue row resolves to the same order instead of inserting a duplicate).
   * Callers never take it from tool input.
   */
  orderId?: string;
  /**
   * Optional historical order date (used by CSV imports). Tool callers never
   * supply it, so create_order and submit_draft still default to today.
   */
  orderDate?: string;
}

export interface CreatedOrder {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  total: number;
  items: Array<{
    lineNo: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceCents: number;
  }>;
}

export type CreateOrderResult =
  | { ok: true; order: CreatedOrder }
  | { ok: false; reason: "customer_not_found" | "product_not_found" };

export interface OrderDetail extends OrderSummary {
  items: Array<{
    line_no: number;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price_cents: number;
  }>;
}

/**
 * The sales data layer. The production implementation takes a TenantRunner, so
 * the router chooses the shared or dedicated database and the company is set per
 * transaction. Tests can supply a fake runner without changing tool code.
 */
export interface SalesService {
  listOrders(ctx: TenantContext, input: ListOrdersInput): Promise<OrderPage>;
  getSalesSummary(
    ctx: TenantContext,
    input: { groupBy: SummaryGroupBy; limit: number }
  ): Promise<SalesSummary>;
  createOrder(
    ctx: TenantContext,
    input: CreateOrderInput
  ): Promise<CreateOrderResult>;
  getOrder(ctx: TenantContext, orderId: string): Promise<OrderDetail | null>;
  getOrderFormOptions(ctx: TenantContext): Promise<OrderFormOptions>;
}

/** Reads an already-saved order for an idempotent retry (same shape as a fresh one). */
async function readExistingOrder(
  db: TenantDb,
  orgId: string,
  orderId: string
): Promise<CreatedOrder | null> {
  const header = await db.query<OrderSummary>(GET_ORDER_SQL, [orgId, orderId]);
  const order = header.rows[0];
  if (!order) return null;
  const itemRows = await db.query<OrderDetail["items"][number]>(
    GET_ORDER_ITEMS_SQL,
    [orgId, orderId]
  );
  return {
    orderId: order.order_id,
    orderDate: order.order_date,
    status: order.status,
    customerId: order.customer_id,
    customerName: order.customer_name,
    total: Number(order.total),
    items: itemRows.rows.map((item) => ({
      lineNo: item.line_no,
      productId: item.product_id,
      productName: item.product_name,
      quantity: item.quantity,
      unitPriceCents: item.unit_price_cents,
    })),
  };
}

export function createPostgresSalesService(
  runner: TenantRunner
): SalesService {
  return {
    async listOrders(ctx, input) {
      const rows = await runner(ctx, (db) =>
        db
          .query<OrderSummary>(LIST_ORDERS_SQL, [
            ctx.orgId,
            input.startDate ?? null,
            input.endDate ?? null,
            input.customerId ?? null,
            input.productId ?? null,
            input.status ?? null,
            input.cursor?.date ?? null,
            input.cursor?.id ?? null,
            input.limit + 1,
          ])
          .then((r) => r.rows)
      );

      const hasMore = rows.length > input.limit;
      const page = hasMore ? rows.slice(0, input.limit) : rows;
      const last = page.at(-1);
      return {
        orders: page,
        hasMore,
        nextCursor:
          hasMore && last ? encodeCursor(last.order_date, last.order_id) : null,
      };
    },

    async getSalesSummary(ctx, input) {
      const spec: SummaryQuerySpec = SUMMARY_QUERIES[input.groupBy];
      const rows = await runner(ctx, (db) =>
        db
          .query<SummaryRow>(spec.sql, [ctx.orgId, input.limit])
          .then((r) => r.rows)
      );
      return {
        groupBy: input.groupBy,
        description: spec.description,
        rows,
      };
    },

    async createOrder(ctx, input) {
      return runner(ctx, async (db: TenantDb) => {
        // A retried draft submission arrives with the same deterministic ID.
        // Returning the saved order makes the write idempotent.
        if (input.orderId) {
          const existing = await readExistingOrder(db, ctx.orgId, input.orderId);
          if (existing) return { ok: true, order: existing } as const;
        }

        const custRes = await db.query<{ customer_id: string; name: string }>(
          CREATE_ORDER_SELECT_CUSTOMER_SQL,
          [ctx.orgId, input.customerId]
        );
        const customer = custRes.rows[0];
        if (!customer) {
          return { ok: false, reason: "customer_not_found" } as const;
        }

        const productIds = [...new Set(input.items.map((item) => item.productId))];
        const prodRes = await db.query<{
          product_id: string;
          name: string;
          catalog_price_cents: number;
        }>(CREATE_ORDER_SELECT_PRODUCTS_SQL, [ctx.orgId, productIds]);

        const productMap = new Map(
          prodRes.rows.map((p) => [p.product_id, p])
        );
        for (const item of input.items) {
          if (!productMap.has(item.productId)) {
            return { ok: false, reason: "product_not_found" } as const;
          }
        }

        const orderId =
          input.orderId ?? `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const orderDate =
          input.orderDate ?? new Date().toISOString().slice(0, 10);

        await db.query(CREATE_ORDER_INSERT_ORDER_SQL, [
          ctx.orgId,
          orderId,
          input.customerId,
          orderDate,
          input.status,
        ]);

        let totalCents = 0;
        const insertedItems: CreatedOrder["items"] = [];
        for (let idx = 0; idx < input.items.length; idx++) {
          const item = input.items[idx];
          const prod = productMap.get(item.productId);
          if (!prod) {
            // The pre-check above should make this unreachable. Throw so the
            // transaction rolls back instead of committing an empty order.
            throw new Error("product disappeared during create_order");
          }

          const lineNo = idx + 1;
          await db.query(CREATE_ORDER_INSERT_ITEM_SQL, [
            ctx.orgId,
            orderId,
            lineNo,
            prod.product_id,
            item.quantity,
            prod.catalog_price_cents,
          ]);
          totalCents += item.quantity * prod.catalog_price_cents;
          insertedItems.push({
            lineNo,
            productId: prod.product_id,
            productName: prod.name,
            quantity: item.quantity,
            unitPriceCents: prod.catalog_price_cents,
          });
        }

        return {
          ok: true,
          order: {
            orderId,
            orderDate,
            status: input.status,
            customerId: customer.customer_id,
            customerName: customer.name,
            total: Number((totalCents / 100).toFixed(2)),
            items: insertedItems,
          },
        } as const;
      });
    },

    async getOrderFormOptions(ctx) {
      return runner(ctx, async (db) => {
        const customers = await db
          .query<OrderFormCustomer>(ORDER_FORM_CUSTOMERS_SQL, [ctx.orgId, 100])
          .then((result) => result.rows);
        const products = await db
          .query<OrderFormProduct>(ORDER_FORM_PRODUCTS_SQL, [ctx.orgId, 100])
          .then((result) => result.rows);
        return { customers, products };
      });
    },

    async getOrder(ctx, orderId) {
      return runner(ctx, async (db) => {
        const header = await db.query<OrderSummary>(GET_ORDER_SQL, [
          ctx.orgId,
          orderId,
        ]);
        const order = header.rows[0];
        if (!order) return null;

        const items = await db.query<OrderDetail["items"][number]>(
          GET_ORDER_ITEMS_SQL,
          [ctx.orgId, orderId]
        );
        return { ...order, items: items.rows };
      });
    },
  };
}

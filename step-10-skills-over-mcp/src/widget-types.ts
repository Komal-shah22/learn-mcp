/**
 * Payload shapes shared by the MCP server (which produces them) and the React
 * widgets (which render them). Kept free of runtime dependencies so both the
 * Worker and the browser bundles can import the types.
 */

export const WIDGET_RESOURCE_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
} as const;

export interface OrderSummaryPayload {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  total: number;
}

export interface OrdersTablePayload {
  orders: OrderSummaryPayload[];
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export type SummaryGroupByPayload = "month" | "product" | "customer";

export interface SalesChartPayload {
  groupBy: SummaryGroupByPayload;
  description: string;
  rows: Array<Record<string, string | number | null>>;
}

export interface OrderFormCustomer {
  id: string;
  name: string;
  city: string;
}

export interface OrderFormProduct {
  id: string;
  name: string;
  priceCents: number;
}

export interface OrderFormPayload {
  companyName: string;
  customers: OrderFormCustomer[];
  products: OrderFormProduct[];
}

export interface CreatedOrderPayload {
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

/**
 * The subset of an MCP CallToolResult that a widget needs. `ontoolresult` and
 * `callServerTool` both deliver this shape.
 */
export interface ToolResultLike {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

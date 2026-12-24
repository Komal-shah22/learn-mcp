/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createD1DirectoryService } from "../src/directory-service";
import { createTestEmbedder } from "../src/embedding";
import { createMultiTenantSalesServer } from "../src/index";
import { createRetrievalService } from "../src/retrieval-service";
import { createPostgresSettingsService } from "../src/settings-service";
import type { TenantContext } from "../src/tenant";
import { getUserState, type UserStateEnv } from "../src/user-state";
import { WIDGET_RESOURCE_URIS } from "../src/widget-types";
import {
  createFakePlaybookService,
  createFakeSettingsRunner,
  FakeImportStore,
  FakeQueueProducer,
  FakeSalesStore,
  MemoryKv,
} from "./fakes";
import { FakeRetrievalStore } from "./retrieval-fakes";
import { mcpCall, tenantContext, toolText } from "../tests/tenancy/helpers";

const store = new FakeSalesStore();
const kv = new MemoryKv();
const settings = createPostgresSettingsService(
  createFakeSettingsRunner(store),
  kv.asKvNamespace()
);
const playbook = createFakePlaybookService(store);
const sales = store.createSalesService();
const retrieval = createRetrievalService(
  new FakeRetrievalStore(createTestEmbedder()).runner,
  createTestEmbedder(),
  { minSimilarity: 0.1 }
);

const sharedCtx = tenantContext({
  orgId: "org-widgets-shared",
  userId: "user-widgets-shared",
  orgName: "Acme Shared Distributor",
  tier: "shared",
});
const enterpriseCtx = tenantContext({
  orgId: "org-widgets-enterprise",
  userId: "user-widgets-enterprise",
  orgName: "Big Retail Enterprise",
  tier: "enterprise",
});

store.addCustomer(sharedCtx, "cust-acme", "Acme Customer", "Lahore");
store.addProduct(sharedCtx, "prod-acme", "Acme Widget", 2500);
store.addProduct(sharedCtx, "prod-acme-2", "Acme Gadget", 1500);
store.addOrder(sharedCtx, {
  orderId: "ORD-ACME-1001",
  orderDate: "2026-01-10",
  status: "paid",
  customerId: "cust-acme",
  items: [{ productId: "prod-acme", quantity: 2, unitPriceCents: 2500 }],
});

store.addCustomer(enterpriseCtx, "cust-retail", "Big Retail Customer", "Karachi");
store.addProduct(enterpriseCtx, "prod-retail", "Retail Pallet", 900000);
store.addOrder(enterpriseCtx, {
  orderId: "ORD-RETAIL-9001",
  orderDate: "2026-02-20",
  status: "paid",
  customerId: "cust-retail",
  items: [{ productId: "prod-retail", quantity: 1, unitPriceCents: 900000 }],
});

function serverFor(ctx: TenantContext) {
  return createMultiTenantSalesServer({
    ctx,
    authDb: env.AUTH_DB,
    sales,
    settings,
    playbook,
    directory: createD1DirectoryService(env.AUTH_DB, "https://example.com"),
    retrieval,
    userState: getUserState(env as unknown as UserStateEnv, ctx),
    imports: new FakeImportStore().createFakeImportService(),
    orderImports: new FakeQueueProducer(),
  });
}

describe("MCP Apps widgets", () => {
  it("points each widget tool at its ui:// resource with model-facing descriptions", async () => {
    const response = await mcpCall(serverFor(sharedCtx), "tools/list");
    expect(response.error).toBeUndefined();
    const tools = response.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const listOrders = byName.get("list_orders");
    const salesSummary = byName.get("get_sales_summary");
    const orderForm = byName.get("show_order_form");
    const createOrder = byName.get("create_order");

    expect(listOrders).toBeDefined();
    expect(salesSummary).toBeDefined();
    expect(orderForm).toBeDefined();
    expect(createOrder).toBeDefined();

    const resourceUri = (tool: (typeof tools)[number] | undefined) => {
      const meta = tool?._meta as
        | { ui?: { resourceUri?: string }; ["ui/resourceUri"]?: string }
        | undefined;
      return meta?.ui?.resourceUri ?? meta?.["ui/resourceUri"];
    };

    expect(resourceUri(listOrders)).toBe(WIDGET_RESOURCE_URIS.ordersTable);
    expect(resourceUri(salesSummary)).toBe(WIDGET_RESOURCE_URIS.salesChart);
    expect(resourceUri(orderForm)).toBe(WIDGET_RESOURCE_URIS.orderForm);
    expect(resourceUri(createOrder)).toBeUndefined();

    expect(listOrders?.description).toMatch(/OrdersTable widget/i);
    expect(listOrders?.description).toMatch(/table/i);
    expect(salesSummary?.description).toMatch(/SalesChart widget/i);
    expect(salesSummary?.description).toMatch(/chart/i);
    expect(orderForm?.description).toMatch(/OrderForm widget/i);
    expect(orderForm?.description).toMatch(/form/i);
    expect(orderForm?.description).toMatch(/create_order/);
    expect(createOrder?.description).toMatch(/OrderForm widget/i);

    expect(orderForm?.annotations?.readOnlyHint).toBe(true);
    expect(createOrder?.annotations?.readOnlyHint).toBe(false);
    // show_order_form accepts only prefill IDs/quantities, never a company ID.
    expect(Object.keys(orderForm?.inputSchema?.properties ?? {}).sort()).toEqual(
      ["customerId", "productId", "quantity", "status"]
    );
  });

  it("registers each widget as a self-contained ui:// MCP App resource", async () => {
    const server = serverFor(sharedCtx);
    const list = await mcpCall(server, "resources/list");
    expect(list.error).toBeUndefined();
    const uris = (list.result?.resources ?? []).map((resource) => resource.uri);
    expect(uris).toContain(WIDGET_RESOURCE_URIS.ordersTable);
    expect(uris).toContain(WIDGET_RESOURCE_URIS.salesChart);
    expect(uris).toContain(WIDGET_RESOURCE_URIS.orderForm);

    const expectations: Array<[string, RegExp]> = [
      [WIDGET_RESOURCE_URIS.ordersTable, /Stockroom Orders Table/],
      [WIDGET_RESOURCE_URIS.salesChart, /Stockroom Sales Chart/],
      [WIDGET_RESOURCE_URIS.orderForm, /Stockroom Order Form/],
    ];

    for (const [uri, marker] of expectations) {
      const read = await mcpCall(server, "resources/read", { uri });
      expect(read.error, uri).toBeUndefined();
      const content = read.result?.contents?.[0];
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe("text/html;profile=mcp-app");
      const html = content?.text ?? "";
      expect(html).toContain("<!doctype html>");
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain('<script type="module">');
      expect(html).not.toContain("<script src=");
      expect(html).not.toContain("<link ");
      expect(html).not.toMatch(/https?:\/\/[^"'`\s]+\.(?:js|css)/);
      expect(html).toMatch(marker);
      // Each bundle is self-contained but kept well under the host payload cap.
      expect(html.length).toBeLessThan(1_000_000);
    }
  });

  it("loads order form options only for the signed-in company", async () => {
    const shared = await mcpCall(serverFor(sharedCtx), "tools/call", {
      name: "show_order_form",
      arguments: {},
    });
    expect(shared.result?.isError).toBeFalsy();
    const sharedPayload = shared.result?.structuredContent as {
      companyName: string;
      customers: Array<{ id: string; name: string }>;
      products: Array<{ id: string; name: string; priceCents: number }>;
      cacheScope: string;
    };
    expect(sharedPayload.cacheScope).toBe("private");
    expect(sharedPayload.companyName).toBe("Acme Shared Distributor");
    expect(sharedPayload.customers.map((customer) => customer.id)).toEqual([
      "cust-acme",
    ]);
    expect(sharedPayload.products.map((product) => product.id).sort()).toEqual([
      "prod-acme",
      "prod-acme-2",
    ]);
    const sharedText = toolText(shared);
    expect(sharedText).toContain("Acme Customer");
    expect(sharedText).not.toContain("Big Retail Customer");
    expect(sharedText).not.toContain("Retail Pallet");

    const enterprise = await mcpCall(serverFor(enterpriseCtx), "tools/call", {
      name: "show_order_form",
      arguments: {},
    });
    const enterprisePayload = enterprise.result?.structuredContent as {
      customers: Array<{ id: string }>;
      products: Array<{ id: string }>;
    };
    expect(enterprisePayload.customers.map((customer) => customer.id)).toEqual([
      "cust-retail",
    ]);
    expect(enterprisePayload.products.map((product) => product.id)).toEqual([
      "prod-retail",
    ]);
    const enterpriseText = toolText(enterprise);
    expect(enterpriseText).not.toContain("Acme Customer");
    expect(enterpriseText).not.toContain("Acme Widget");
  });

  it("creates an order when the widget calls create_order back and re-checks the company", async () => {
    const server = serverFor(sharedCtx);
    const created = await mcpCall(server, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-acme",
        status: "pending",
        items: [
          { productId: "prod-acme", quantity: 2 },
          { productId: "prod-acme-2", quantity: 1 },
        ],
      },
    });
    expect(created.error).toBeUndefined();
    expect(created.result?.isError).toBeFalsy();
    const payload = created.result?.structuredContent as {
      order: {
        orderId: string;
        customerName: string;
        status: string;
        total: number;
        items: Array<{ productId: string; quantity: number }>;
      };
      cacheScope: string;
    };
    expect(payload.cacheScope).toBe("private");
    expect(payload.order.orderId).toMatch(/^ORD-/);
    expect(payload.order.customerName).toBe("Acme Customer");
    expect(payload.order.status).toBe("pending");
    expect(payload.order.total).toBe(65);
    expect(payload.order.items).toHaveLength(2);

    // The widget's callback uses the same tools/call path as the model: a
    // forged company ID in the arguments cannot reach the other company.
    const crossTenant = await mcpCall(server, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-retail",
        status: "pending",
        items: [{ productId: "prod-retail", quantity: 1 }],
      },
    });
    expect(crossTenant.result?.isError).toBe(true);
    expect(toolText(crossTenant)).toContain("Customer not found for this company.");
    expect(
      store.ordersFor(enterpriseCtx).some((order) => order.orderId === payload.order.orderId)
    ).toBe(false);

    // The order is scoped to the shared company and visible through list_orders.
    const listed = await mcpCall(server, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(toolText(listed)).toContain(payload.order.orderId);
    expect(toolText(listed)).toContain("ORD-ACME-1001");
    expect(toolText(listed)).not.toContain("ORD-RETAIL-9001");
  });
});

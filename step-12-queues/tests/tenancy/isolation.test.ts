/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createD1DirectoryService } from "../../src/directory-service";
import { createTestEmbedder } from "../../src/embedding";
import { createMultiTenantSalesServer } from "../../src/index";
import { createRetrievalService } from "../../src/retrieval-service";
import { createPostgresSettingsService } from "../../src/settings-service";
import { resolveTenantContext, type TenantContext } from "../../src/tenant";
import {
  createFakePlaybookService,
  createFakeSettingsRunner,
  FakeImportStore,
  FakeQueueProducer,
  FakeSalesStore,
  MemoryKv,
} from "../../test/fakes";
import { FakeRetrievalStore } from "../../test/retrieval-fakes";
import {
  mcpCall,
  seedMembership,
  seedOrganization,
  seedTenant,
  seedUser,
  tenantContext,
  testUserState,
  toolText,
  uniqueId,
} from "./helpers";

const ACME_ORDER = "ORD-ACME-1001";
const RETAIL_ORDER = "ORD-RETAIL-9001";

describe("cross-tenant isolation", () => {
  let sharedCtx: TenantContext;
  let enterpriseCtx: TenantContext;
  let sharedUserId: string;
  let enterpriseUserId: string;
  const store = new FakeSalesStore();
  const kv = new MemoryKv();
  const settings = createPostgresSettingsService(
    createFakeSettingsRunner(store),
    kv.asKvNamespace()
  );
  const playbook = createFakePlaybookService(store);
  const sales = store.createSalesService();
  const retrievalStore = new FakeRetrievalStore(createTestEmbedder());
  const retrieval = createRetrievalService(
    retrievalStore.runner,
    createTestEmbedder(),
    { minSimilarity: 0.1 }
  );

  beforeAll(async () => {
    const sharedOrg = uniqueId("org-acme");
    const enterpriseOrg = uniqueId("org-retail");
    sharedUserId = uniqueId("user-acme");
    enterpriseUserId = uniqueId("user-retail");

    await seedOrganization(sharedOrg, "Acme Shared Distributor");
    await seedUser(sharedUserId, `${sharedUserId}@example.com`, "Alice Acme");
    await seedMembership(sharedOrg, sharedUserId, "admin");
    await seedTenant(sharedOrg, "shared");

    await seedOrganization(enterpriseOrg, "Big Retail Enterprise");
    await seedUser(
      enterpriseUserId,
      `${enterpriseUserId}@example.com`,
      "Erin Retail"
    );
    await seedMembership(enterpriseOrg, enterpriseUserId, "admin");
    await seedTenant(enterpriseOrg, "enterprise");

    const shared = await resolveTenantContext(
      env.AUTH_DB,
      sharedUserId,
      sharedOrg
    );
    const enterprise = await resolveTenantContext(
      env.AUTH_DB,
      enterpriseUserId,
      enterpriseOrg
    );
    if (!shared || !enterprise) {
      throw new Error("test fixtures did not resolve their tenant contexts");
    }
    sharedCtx = shared;
    enterpriseCtx = enterprise;

    store.addCustomer(sharedCtx, "cust-acme", "Acme Customer", "Lahore");
    store.addProduct(sharedCtx, "prod-acme", "Acme Widget", 2500);
    store.addOrder(sharedCtx, {
      orderId: ACME_ORDER,
      orderDate: "2026-01-10",
      status: "paid",
      customerId: "cust-acme",
      items: [{ productId: "prod-acme", quantity: 2, unitPriceCents: 2500 }],
    });

    store.addCustomer(
      enterpriseCtx,
      "cust-retail",
      "Big Retail Customer",
      "Karachi"
    );
    store.addProduct(enterpriseCtx, "prod-retail", "Retail Pallet", 900000);
    store.addOrder(enterpriseCtx, {
      orderId: RETAIL_ORDER,
      orderDate: "2026-02-20",
      status: "paid",
      customerId: "cust-retail",
      items: [
        { productId: "prod-retail", quantity: 1, unitPriceCents: 900000 },
      ],
    });

    store.setSettings(sharedCtx, {
      currency: "USD",
      fiscalYearStartMonth: 1,
      salesThresholdCents: 500000,
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: sharedUserId,
    });
    store.setSettings(enterpriseCtx, {
      currency: "CAD",
      fiscalYearStartMonth: 7,
      salesThresholdCents: 90000000,
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: enterpriseUserId,
    });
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
      userState: testUserState(ctx),
      imports: new FakeImportStore().createFakeImportService(),
      orderImports: new FakeQueueProducer(),
    });
  }

  it("lists only the signed-in company's orders", async () => {
    const response = await mcpCall(serverFor(sharedCtx), "tools/call", {
      name: "list_orders",
      arguments: {},
    });

    expect(response.error).toBeUndefined();
    const text = toolText(response);
    expect(text).toContain(ACME_ORDER);
    expect(text).not.toContain(RETAIL_ORDER);
    expect(text).not.toContain("Big Retail Customer");
  });

  it("refuses a guessed order ID from another company", async () => {
    expect(await sales.getOrder(sharedCtx, RETAIL_ORDER)).toBeNull();
    expect((await sales.getOrder(sharedCtx, ACME_ORDER))?.order_id).toBe(
      ACME_ORDER
    );
  });

  it("cannot reach another company's customer or product by ID", async () => {
    const filtered = await mcpCall(serverFor(sharedCtx), "tools/call", {
      name: "list_orders",
      arguments: { customerId: "cust-retail", productId: "prod-retail" },
    });
    expect(toolText(filtered)).toBe("No orders matched those filters.");

    const created = await mcpCall(serverFor(sharedCtx), "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-retail",
        status: "pending",
        items: [{ productId: "prod-retail", quantity: 1 }],
      },
    });
    expect(created.result?.isError).toBe(true);
    expect(toolText(created)).toContain("Customer not found for this company.");
  });

  it("refuses another company's order resource URI and missing IDs alike", async () => {
    const server = serverFor(sharedCtx);

    const own = await mcpCall(server, "resources/read", {
      uri: `order://${ACME_ORDER}`,
    });
    expect(own.error).toBeUndefined();
    expect(own.result?.contents?.[0]?.text).toContain(ACME_ORDER);

    const otherCompany = await mcpCall(server, "resources/read", {
      uri: `order://${RETAIL_ORDER}`,
    });
    expect(otherCompany.error).toBeDefined();
    expect(JSON.stringify(otherCompany)).not.toContain("Big Retail Customer");
    expect(JSON.stringify(otherCompany)).not.toContain("Retail Pallet");

    const guessed = await mcpCall(server, "resources/read", {
      uri: "order://ORD-DOES-NOT-EXIST",
    });
    expect(guessed.error).toBeDefined();
    expect(guessed.error?.code).toBe(otherCompany.error?.code);
  });

  it("lists only the signed-in company's order resources", async () => {
    const response = await mcpCall(serverFor(sharedCtx), "resources/list");
    const uris =
      response.result?.resources?.map((resource) => resource.uri) ?? [];

    expect(uris).toContain(`order://${ACME_ORDER}`);
    expect(uris).not.toContain(`order://${RETAIL_ORDER}`);
  });

  it("still blocks a query whose WHERE clause was removed (RLS model)", () => {
    // The fake store stands in for a transaction with app.tenant_id set. Even a
    // query with no org_id predicate only sees the session tenant's rows, which
    // is exactly what FORCE ROW LEVEL SECURITY provides in Neon.
    const leaked = store.unsafeSelectAll(sharedCtx);
    expect(leaked.map((order) => order.orderId)).toContain(ACME_ORDER);
    expect(leaked.map((order) => order.orderId)).not.toContain(RETAIL_ORDER);
    expect(leaked.every((order) => order.orgId === sharedCtx.orgId)).toBe(true);
  });

  it("keeps KV settings under company-scoped keys and never crosses tenants", async () => {
    const acme = await settings.get(sharedCtx);
    const retail = await settings.get(enterpriseCtx);

    expect(acme.currency).toBe("USD");
    expect(retail.currency).toBe("CAD");
    expect(kv.has(`org:${sharedCtx.orgId}:settings`)).toBe(true);
    expect(kv.has(`org:${enterpriseCtx.orgId}:settings`)).toBe(true);
    expect(`org:${sharedCtx.orgId}:settings`).not.toBe(
      `org:${enterpriseCtx.orgId}:settings`
    );

    const response = await mcpCall(serverFor(sharedCtx), "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    const text = toolText(response);
    expect(text).toContain("USD");
    expect(text).not.toContain("CAD");
  });

  it("clears only the updating company's settings cache", async () => {
    await settings.get(sharedCtx);
    await settings.get(enterpriseCtx);

    await settings.update(sharedCtx, { currency: "EUR" });

    expect(kv.has(`org:${sharedCtx.orgId}:settings`)).toBe(false);
    expect(kv.has(`org:${enterpriseCtx.orgId}:settings`)).toBe(true);
    expect((await settings.get(sharedCtx)).currency).toBe("EUR");
    expect((await settings.get(enterpriseCtx)).currency).toBe("CAD");
  });

  it("refuses settings updates from non-admins", async () => {
    const memberCtx: TenantContext = {
      ...sharedCtx,
      role: "member",
      userId: sharedUserId,
    };

    const before = await settings.get(sharedCtx);
    const response = await mcpCall(serverFor(memberCtx), "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "GBP" },
    });

    expect(response.result?.isError).toBe(true);
    expect(toolText(response)).toContain("403");
    expect((await settings.get(sharedCtx)).currency).toBe(before.currency);
  });

  it("does not accept a company or user ID as tool input", async () => {
    const response = await mcpCall(serverFor(sharedCtx), "tools/list");
    const tools = response.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(9);

    const forbidden = new Set([
      "orgId",
      "org_id",
      "organizationId",
      "organization_id",
      "companyId",
      "company_id",
      "tenantId",
      "tenant_id",
      "userId",
      "user_id",
    ]);

    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema?.properties ?? {});
      for (const name of properties) {
        expect(
          forbidden.has(name),
          `${tool.name} must not accept ${name}`
        ).toBe(false);
      }
    }
  });

  it("refuses a token that switches to a company the user does not belong to", async () => {
    const switched = await resolveTenantContext(
      env.AUTH_DB,
      sharedUserId,
      enterpriseCtx.orgId
    );
    expect(switched).toBeNull();
  });

  it("uses the same tool code for shared and dedicated tiers", async () => {
    const response = await mcpCall(serverFor(enterpriseCtx), "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    const text = toolText(response);
    expect(text).toContain(RETAIL_ORDER);
    expect(text).not.toContain(ACME_ORDER);
  });
});

describe("tool surface", () => {
  it("contains the company, settings and membership tools", async () => {
    const ctx = tenantContext({
      orgId: "org-tools",
      userId: "user-tools",
    });
    const store = new FakeSalesStore();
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
    const server = createMultiTenantSalesServer({
      ctx,
      authDb: env.AUTH_DB,
      sales: store.createSalesService(),
      settings,
      playbook,
      directory: createD1DirectoryService(env.AUTH_DB, "https://example.com"),
      retrieval,
      userState: testUserState(ctx),
      imports: new FakeImportStore().createFakeImportService(),
      orderImports: new FakeQueueProducer(),
    });

    const response = await mcpCall(server, "tools/list");
    const names = (response.result?.tools ?? []).map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "list_orders",
        "get_sales_summary",
        "create_order",
        "list_company_members",
        "list_my_companies",
        "get_company_settings",
        "update_company_settings",
        "invite_member",
        "remove_member",
        "search_sales_policy",
        "find_products",
        "add_policy_document",
        "add_to_draft",
        "view_draft",
        "clear_draft",
        "submit_draft",
        "bulk_import_orders",
        "get_import_status",
      ])
    );
  });
});

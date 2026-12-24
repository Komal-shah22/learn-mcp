/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createD1DirectoryService } from "../../src/directory-service";
import { createTestEmbedder } from "../../src/embedding";
import {
  createMultiTenantSalesServer,
  type ServerDeps,
} from "../../src/index";
import { createRetrievalService } from "../../src/retrieval-service";
import { createPostgresSettingsService } from "../../src/settings-service";
import type { TenantContext } from "../../src/tenant";
import {
  draftOrderId,
  rateLimitMessage,
  RATE_LIMIT_MAX_WRITES,
  userStateObjectName,
  type UserState,
  type UserStateEnv,
} from "../../src/user-state";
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
  tenantContext,
  testUserState,
  toolText,
  uniqueId,
  type JsonRpcResponse,
} from "./helpers";

function makeServer(ctx: TenantContext, store: FakeSalesStore) {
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
    imports: new FakeImportStore().createFakeImportService(),
    orderImports: new FakeQueueProducer(),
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
    response,
    isError: response.result?.isError === true,
    text: toolText(response),
    structured: response.result?.structuredContent as
      | Record<string, unknown>
      | undefined,
  };
}

function rawStub(ctx: TenantContext) {
  return (env as unknown as UserStateEnv).USER_STATE.getByName(
    userStateObjectName(ctx)
  );
}

async function resetWriteHits(ctx: TenantContext) {
  await runInDurableObject(rawStub(ctx), async (_instance, state) => {
    state.storage.sql.exec("DELETE FROM write_hits");
  });
}

function draftTestContext(prefix: string, store: FakeSalesStore): TenantContext {
  const ctx = tenantContext({
    orgId: uniqueId(`${prefix}-org`),
    userId: uniqueId(`${prefix}-user`),
  });
  store.addCustomer(ctx, "cust-1", "Karachi Foods", "Karachi");
  store.addProduct(ctx, "prod-1", "Basmati Rice 5kg", 2400);
  store.addProduct(ctx, "prod-2", "Cooking Oil 5L", 2950);
  return ctx;
}

describe("UserState Durable Object naming and isolation", () => {
  it("names one object per company and user, and never shares across companies", async () => {
    const sharedUserId = uniqueId("user-same");
    const ctxA = tenantContext({ orgId: uniqueId("org-a"), userId: sharedUserId });
    const ctxB = tenantContext({ orgId: uniqueId("org-b"), userId: sharedUserId });
    const otherUser = tenantContext({
      orgId: ctxA.orgId,
      userId: uniqueId("user-other"),
    });

    expect(userStateObjectName(ctxA)).toBe(
      `org:${ctxA.orgId}:user:${sharedUserId}`
    );
    expect(userStateObjectName(ctxA)).not.toBe(userStateObjectName(ctxB));
    expect(userStateObjectName(ctxA)).not.toBe(userStateObjectName(otherUser));

    const store = new FakeSalesStore();
    const serverA = makeServer(ctxA, store);
    const serverB = makeServer(ctxB, store);
    const serverOther = makeServer(otherUser, store);

    const added = await callTool(serverA, "add_to_draft", {
      customerId: "cust-a",
      productId: "prod-a",
      quantity: 2,
    });
    expect(added.isError).toBe(false);

    const seenByB = await callTool(serverB, "view_draft");
    expect(seenByB.isError).toBe(false);
    expect(seenByB.text).toContain("No draft order is saved");
    expect(seenByB.text).not.toContain("cust-a");

    const seenByOther = await callTool(serverOther, "view_draft");
    expect(seenByOther.text).toContain("No draft order is saved");
  });

  it("keeps rate-limit counters separate per company and per user", async () => {
    const sharedUserId = uniqueId("user-rate-same");
    const ctxA = tenantContext({ orgId: uniqueId("org-rate-a"), userId: sharedUserId });
    const ctxB = tenantContext({ orgId: uniqueId("org-rate-b"), userId: sharedUserId });

    const stubA = testUserState(ctxA);
    const stubB = testUserState(ctxB);
    for (let i = 0; i < RATE_LIMIT_MAX_WRITES; i++) {
      expect((await stubA.checkWriteLimit()).allowed).toBe(true);
    }
    expect((await stubA.checkWriteLimit()).allowed).toBe(false);
    expect((await stubB.checkWriteLimit()).allowed).toBe(true);
  });
});

describe("draft order tools", () => {
  it("advertises the right annotations and no tenant-ID inputs", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("draft-surface", store);
    const server = makeServer(ctx, store);
    const response = await mcpCall(server, "tools/list");
    const tools = response.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.get("add_to_draft")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("view_draft")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("clear_draft")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("submit_draft")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const props = Object.keys(byName.get(name)?.inputSchema?.properties ?? {});
      for (const forbidden of ["orgId", "userId", "organizationId", "tenantId"]) {
        expect(props, `${name} must not accept ${forbidden}`).not.toContain(
          forbidden
        );
      }
    }
  });

  it("builds a draft over several calls, merges repeated products, and clears it", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("draft-build", store);
    const server = makeServer(ctx, store);

    const empty = await callTool(server, "add_to_draft", {});
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain("Provide at least one change");

    const started = await callTool(server, "add_to_draft", {
      customerId: "cust-1",
    });
    expect(started.isError).toBe(false);
    expect(started.text).toContain("customer: cust-1");
    expect(started.text).toContain("status: pending");
    expect(started.text).toContain("(no products yet)");

    await callTool(server, "add_to_draft", { productId: "prod-1", quantity: 2 });
    await callTool(server, "add_to_draft", { productId: "prod-2", quantity: 1 });
    const merged = await callTool(server, "add_to_draft", {
      productId: "prod-1",
      quantity: 3,
    });
    expect(merged.isError).toBe(false);
    expect(merged.text).toContain("prod-1 x5");
    expect(merged.text).toContain("prod-2 x1");
    expect(merged.text).not.toContain("(not set)");
    expect(merged.text).toContain("expires if untouched for 24 hours");

    const view = await callTool(server, "view_draft");
    expect(view.isError).toBe(false);
    const draft = view.structured?.draft as {
      customerId: string;
      status: string;
      itemCount: number;
      totalQuantity: number;
      items: Array<{ productId: string; quantity: number }>;
    };
    expect(draft).toMatchObject({
      customerId: "cust-1",
      status: "pending",
      itemCount: 2,
      totalQuantity: 6,
    });

    const paid = await callTool(server, "add_to_draft", { status: "paid" });
    expect(paid.text).toContain("status: paid");

    const cleared = await callTool(server, "clear_draft");
    expect(cleared.isError).toBe(false);
    expect(cleared.text).toContain("Draft order cleared");
    expect(cleared.structured).toMatchObject({ cleared: true });

    const clearedAgain = await callTool(server, "clear_draft");
    expect(clearedAgain.text).toContain("There was no draft order to clear");
    expect((await callTool(server, "view_draft")).text).toContain(
      "No draft order is saved"
    );
  });

  it("rejects a 21st distinct draft line and quantities over 10,000", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("draft-limits", store);
    const server = makeServer(ctx, store);

    for (let i = 0; i < 20; i++) {
      const added = await callTool(server, "add_to_draft", {
        productId: `prod-${i}`,
        quantity: 1,
      });
      expect(added.isError).toBe(false);
    }
    // The 20 adds above also used the per-minute write allowance; reset only
    // the rate window so this test observes the separate draft-line cap.
    await resetWriteHits(ctx);
    const twentyFirst = await callTool(server, "add_to_draft", {
      productId: "prod-20",
      quantity: 1,
    });
    expect(twentyFirst.isError).toBe(true);
    expect(twentyFirst.text).toContain("20 product lines");

    const view = await callTool(server, "view_draft");
    expect(
      (view.structured?.draft as { itemCount: number }).itemCount
    ).toBe(20);

    // New draft: quantity cap on an existing line.
    const store2 = new FakeSalesStore();
    const ctx2 = draftTestContext("draft-qty", store2);
    const server2 = makeServer(ctx2, store2);
    await callTool(server2, "add_to_draft", { productId: "prod-1", quantity: 9999 });
    const tooMuch = await callTool(server2, "add_to_draft", {
      productId: "prod-1",
      quantity: 2,
    });
    expect(tooMuch.isError).toBe(true);
    expect(tooMuch.text).toContain("10,000 units");
  });
});

describe("submit_draft", () => {
  it("validates, creates the order, clears the draft only after saving, and replays retries", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("submit-flow", store);
    const server = makeServer(ctx, store);

    const noDraft = await callTool(server, "submit_draft");
    expect(noDraft.isError).toBe(true);
    expect(noDraft.text).toContain("No draft order to submit");

    await callTool(server, "add_to_draft", { customerId: "cust-1" });
    const noProducts = await callTool(server, "submit_draft");
    expect(noProducts.isError).toBe(true);
    expect(noProducts.text).toContain("no products yet");
    expect((await callTool(server, "view_draft")).text).toContain("customer: cust-1");
    expect(store.ordersFor(ctx)).toHaveLength(0);

    await callTool(server, "add_to_draft", { productId: "prod-1", quantity: 2 });
    const submitted = await callTool(server, "submit_draft");
    expect(submitted.isError).toBe(false);
    expect(submitted.text).toContain("Submitted the draft as order");
    expect(submitted.text).toContain("The draft has been cleared");
    const order = submitted.structured?.order as {
      orderId: string;
      total: number;
      customerName: string;
    };
    expect(order.customerName).toBe("Karachi Foods");
    expect(order.total).toBe(48);
    expect(store.ordersFor(ctx)).toHaveLength(1);
    expect((await callTool(server, "view_draft")).text).toContain(
      "No draft order is saved"
    );

    // Retry after a successful submit: same order returned, no duplicate.
    const retried = await callTool(server, "submit_draft");
    expect(retried.isError).toBe(false);
    expect(retried.text).toContain("already submitted");
    expect((retried.structured?.order as { orderId: string }).orderId).toBe(
      order.orderId
    );
    expect(store.ordersFor(ctx)).toHaveLength(1);
  });

  it("does not duplicate an order when the save succeeded but the draft was not cleared", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("submit-crash", store);
    const server = makeServer(ctx, store);

    await callTool(server, "add_to_draft", { customerId: "cust-1" });
    await callTool(server, "add_to_draft", { productId: "prod-2", quantity: 1 });

    // Simulate a crash after Neon saved the order but before completeSubmit ran.
    const userState = testUserState(ctx);
    const prepared = await userState.prepareSubmit();
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") throw new Error("unreachable");
    const orderId = draftOrderId(prepared.draft.id);
    const sales = store.createSalesService();
    const saved = await sales.createOrder(ctx, {
      customerId: prepared.draft.customerId,
      status: prepared.draft.status,
      items: prepared.draft.items,
      orderId,
    });
    expect(saved.ok).toBe(true);
    expect(store.ordersFor(ctx)).toHaveLength(1);

    // Client retries submit_draft: the same deterministic order ID returns the
    // existing order, then the draft is cleared.
    const retried = await callTool(server, "submit_draft");
    expect(retried.isError).toBe(false);
    expect((retried.structured?.order as { orderId: string }).orderId).toBe(orderId);
    expect(store.ordersFor(ctx)).toHaveLength(1);
    expect((await callTool(server, "view_draft")).text).toContain(
      "No draft order is saved"
    );

    const replay = await callTool(server, "submit_draft");
    expect(replay.text).toContain("already submitted");
    expect((replay.structured?.order as { orderId: string }).orderId).toBe(orderId);
    expect(store.ordersFor(ctx)).toHaveLength(1);
  });

  it("keeps the draft saved when the customer or a product is not in the company", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("submit-missing", store);
    store.addCustomer(ctx, "cust-other", "Other Customer");
    const server = makeServer(ctx, store);

    await callTool(server, "add_to_draft", {
      customerId: "cust-missing",
      productId: "prod-1",
    });
    const missingCustomer = await callTool(server, "submit_draft");
    expect(missingCustomer.isError).toBe(true);
    expect(missingCustomer.text).toContain("Customer not found for this company");
    expect((await callTool(server, "view_draft")).text).toContain(
      "customer: cust-missing"
    );
    expect(store.ordersFor(ctx)).toHaveLength(0);

    await callTool(server, "clear_draft");
    await callTool(server, "add_to_draft", {
      customerId: "cust-1",
      productId: "prod-missing",
    });
    const missingProduct = await callTool(server, "submit_draft");
    expect(missingProduct.isError).toBe(true);
    expect(missingProduct.text).toContain("Product not found for this company");
    expect((await callTool(server, "view_draft")).text).toContain("prod-missing");
    expect(store.ordersFor(ctx)).toHaveLength(0);
  });
});

describe("per-user write rate limit", () => {
  it("allows 20 writes per minute, refuses the 21st with retry guidance, and keeps reads working", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("rate-tool", store);
    const server = makeServer(ctx, store);

    for (let i = 0; i < RATE_LIMIT_MAX_WRITES; i++) {
      const response = await callTool(server, "add_to_draft", {
        status: i % 2 === 0 ? "pending" : "paid",
      });
      expect(response.isError).toBe(false);
    }

    const limited = await callTool(server, "add_to_draft", { status: "paid" });
    expect(limited.isError).toBe(true);
    expect(limited.text).toContain("Rate limit reached");
    expect(limited.text).toContain("20 write tool calls per user per minute");
    expect(limited.text).toMatch(/Try again in \d+ second\(s\)/);
    expect(limited.text).toMatch(/\(at \d{4}-\d{2}-\d{2}T/);
    expect(limited.text).toContain("Retrying sooner will not work");

    // Reads are not write tools and still work.
    const view = await callTool(server, "view_draft");
    expect(view.isError).toBe(false);
    expect(view.text).toContain("Draft order");

    // Other write tools check the same limit at their start.
    const createOrder = await callTool(server, "create_order", {
      customerId: "cust-1",
      status: "pending",
      items: [{ productId: "prod-1", quantity: 1 }],
    });
    expect(createOrder.isError).toBe(true);
    expect(createOrder.text).toContain("Rate limit reached");
    expect(store.ordersFor(ctx)).toHaveLength(0);

    const updateSettings = await callTool(server, "update_company_settings", {
      currency: "EUR",
    });
    expect(updateSettings.isError).toBe(true);
    expect(updateSettings.text).toContain("Rate limit reached");
    expect(store.settings.has(ctx.orgId)).toBe(false);
  });

  it("counts in a sliding 60-second window and denied calls do not extend it", async () => {
    const ctx = tenantContext({
      orgId: uniqueId("rate-window-org"),
      userId: uniqueId("rate-window-user"),
    });
    const stub = rawStub(ctx);
    const base = 1_800_000_000_000;

    for (let i = 0; i < 20; i++) {
      expect((await stub.checkWriteLimit(base + i * 100)).allowed).toBe(true);
    }
    const denied = await stub.checkWriteLimit(base + 10_000);
    expect(denied).toMatchObject({
      allowed: false,
      limit: 20,
      remaining: 0,
    });
    // Oldest hit leaves at base + 60_000.
    expect(denied.retryAfterSeconds).toBe(50);

    const stillDenied = await stub.checkWriteLimit(base + 30_000);
    expect(stillDenied.allowed).toBe(false);
    expect(stillDenied.retryAfterSeconds).toBe(30);

    expect((await stub.checkWriteLimit(base + 60_000)).allowed).toBe(true);
    expect(rateLimitMessage(denied)).toContain("Retrying sooner will not work");
  });

  it("cannot be slipped past by truly simultaneous calls", async () => {
    const ctx = tenantContext({
      orgId: uniqueId("rate-parallel-org"),
      userId: uniqueId("rate-parallel-user"),
    });
    const stub = rawStub(ctx);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => stub.checkWriteLimit())
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(20);
    const denied = results.filter((result) => !result.allowed);
    expect(denied).toHaveLength(5);
    for (const decision of denied) {
      expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(decision.limit).toBe(20);
    }

    // The same guarantee holds through parallel MCP tool calls.
    const store = new FakeSalesStore();
    const ctx2 = tenantContext({
      orgId: uniqueId("rate-parallel-tool-org"),
      userId: uniqueId("rate-parallel-tool-user"),
    });
    const servers = Array.from({ length: 25 }, () => makeServer(ctx2, store));
    const responses = await Promise.all(
      servers.map((server) => callTool(server, "clear_draft"))
    );
    expect(responses.filter((response) => !response.isError)).toHaveLength(20);
    const refused = responses.filter((response) => response.isError);
    expect(refused).toHaveLength(5);
    for (const response of refused) {
      expect(response.text).toContain("Rate limit reached");
    }
  });
});

describe("draft expiry alarm", () => {
  it("schedules an alarm 24 hours after the last change and clears a stale draft", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("alarm", store);
    const server = makeServer(ctx, store);
    const stub = rawStub(ctx);

    await callTool(server, "add_to_draft", {
      customerId: "cust-1",
      productId: "prod-1",
    });

    const before = Date.now();
    const scheduled = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(scheduled).not.toBeNull();
    expect(scheduled!).toBeGreaterThan(before + 23 * 60 * 60 * 1000);
    expect(scheduled!).toBeLessThanOrEqual(before + 24 * 60 * 60 * 1000 + 5000);

    // Touching the draft moves the alarm later.
    await callTool(server, "add_to_draft", { status: "paid" });
    const rescheduled = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(rescheduled!).toBeGreaterThanOrEqual(scheduled!);

    // Backdate the draft 25 hours, as if it had been untouched that long, and
    // run the alarm handler the way an alarm wake-up would.
    await runInDurableObject(stub, async (instance, state) => {
      const row = state.storage.sql
        .exec<{ value: string }>("SELECT value FROM state WHERE key = 'draft'")
        .one();
      const draft = JSON.parse(row.value) as { updatedAtMs: number };
      draft.updatedAtMs = Date.now() - 25 * 60 * 60 * 1000;
      state.storage.sql.exec(
        "UPDATE state SET value = ? WHERE key = 'draft'",
        JSON.stringify(draft)
      );
      await instance.alarm();
    });

    const view = await callTool(server, "view_draft");
    expect(view.text).toContain("No draft order is saved");
    const alarmAfter = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarmAfter).toBeNull();
  });

  it("reschedules instead of clearing when the alarm fires before the draft is stale", async () => {
    const store = new FakeSalesStore();
    const ctx = draftTestContext("alarm-early", store);
    const server = makeServer(ctx, store);
    const stub = rawStub(ctx);

    await callTool(server, "add_to_draft", { productId: "prod-1" });
    await runInDurableObject(stub, async (instance, state) => {
      // Force an early alarm, then run the handler.
      await state.storage.setAlarm(Date.now() + 1000);
      await instance.alarm();
    });

    const view = await callTool(server, "view_draft");
    expect(view.isError).toBe(false);
    expect(view.text).toContain("prod-1 x1");
    const scheduled = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(scheduled).not.toBeNull();
    expect(scheduled!).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  });
});

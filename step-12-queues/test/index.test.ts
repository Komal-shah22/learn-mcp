/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import rlsMigrationSql from "../db/migrations/005_rls_and_connector_role.sql?raw";
import settingsMigrationSql from "../db/migrations/006_company_settings.sql?raw";
import pgvectorMigrationSql from "../db/migrations/007_pgvector_policies.sql?raw";
import importsMigrationSql from "../db/migrations/009_order_imports.sql?raw";
import tenancyMigrationSql from "../migrations/0002_tenancy.sql?raw";
import enterpriseHyperdriveConfigRaw from "../hyperdrive-enterprise.json?raw";
import hyperdriveConfigRaw from "../hyperdrive.json?raw";
import packageJsonRaw from "../package.json?raw";
import wranglerConfigRaw from "../wrangler.jsonc?raw";
import { findInlineBusinessSql, isScopedByOrgId, looksLikeBusinessQuery } from "../db/query-check";
import dbSource from "../src/db.ts?raw";
import indexSource from "../src/index.ts?raw";
import tenantSource from "../src/tenant.ts?raw";
import widgetTypesSource from "../src/widget-types.ts?raw";
import widgetsSource from "../src/widgets.ts?raw";
import ordersTableSource from "../widgets/src/orders-table.tsx?raw";
import salesChartSource from "../widgets/src/sales-chart.tsx?raw";
import orderFormSource from "../widgets/src/order-form.tsx?raw";
import widgetUiSource from "../widgets/src/ui.tsx?raw";
import * as salesQueries from "../src/sales-queries";
import * as retrievalQueries from "../src/retrieval-queries";
import * as importQueries from "../src/imports-queries";
import orderImportsSource from "../src/order-imports.ts?raw";
import retrievalServiceSource from "../src/retrieval-service.ts?raw";
import { SUMMARY_GROUP_BY, SUMMARY_QUERIES } from "../src/sales-queries";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{ name: string }>;
  };
}

async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const body = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(dataLines.at(-1) ?? "{}") as JsonRpcResponse;
  }
  return JSON.parse(body) as JsonRpcResponse;
}

describe("learn-mcp-step-12 multi-tenant server", () => {
  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("forces RLS on the sales, retrieval, settings and import tables with USING and WITH CHECK", () => {
    expect(rlsMigrationSql).toContain("NOBYPASSRLS");
    expect(rlsMigrationSql).toContain("NOINHERIT");
    expect(rlsMigrationSql).toContain("REVOKE TRUNCATE");
    expect(rlsMigrationSql).toContain("FROM CURRENT_USER");
    expect(rlsMigrationSql).toContain("The migration owner");
    expect(rlsMigrationSql).toContain("REVOKE CREATE ON SCHEMA public");
    expect(rlsMigrationSql).toContain("REVOKE EXECUTE ON ALL FUNCTIONS");
    expect(rlsMigrationSql).toContain("rolbypassrls");

    for (const table of [
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
    ]) {
      expect(rlsMigrationSql).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`
      );
      expect(rlsMigrationSql).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`
      );
    }

    expect(settingsMigrationSql).toContain(
      "ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY"
    );
    expect(settingsMigrationSql).toContain(
      "ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY"
    );
    expect(settingsMigrationSql).toContain(
      "USING (org_id = current_setting('app.tenant_id', true))"
    );
    expect(settingsMigrationSql).toContain(
      "WITH CHECK (org_id = current_setting('app.tenant_id', true))"
    );
    expect(settingsMigrationSql).not.toContain("WITH CHECK (true)");
    expect(rlsMigrationSql).not.toContain("WITH CHECK (true)");

    for (const table of ["policy_documents", "policy_passages"]) {
      expect(pgvectorMigrationSql).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`
      );
      expect(pgvectorMigrationSql).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`
      );
      expect(pgvectorMigrationSql).toContain(
        `USING (org_id = current_setting('app.tenant_id', true))`
      );
      expect(pgvectorMigrationSql).toContain(
        `WITH CHECK (org_id = current_setting('app.tenant_id', true))`
      );
    }
    expect(pgvectorMigrationSql).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(pgvectorMigrationSql).toContain("embedding vector(1024) NOT NULL");
    expect(pgvectorMigrationSql).toContain("description_embedding vector(1024)");
    expect(pgvectorMigrationSql).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(pgvectorMigrationSql).toContain("REVOKE TRUNCATE");

    for (const table of ["imports", "import_rows"]) {
      expect(importsMigrationSql).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`
      );
      expect(importsMigrationSql).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`
      );
      expect(importsMigrationSql).toContain(
        `DROP POLICY IF EXISTS tenant_isolation ON public.${table}`
      );
    }
    expect(importsMigrationSql).toContain("CREATE TABLE IF NOT EXISTS public.imports");
    expect(importsMigrationSql).toContain("CREATE TABLE IF NOT EXISTS public.import_rows");
    expect(importsMigrationSql).toContain("USING (org_id = current_setting('app.tenant_id', true))");
    expect(importsMigrationSql).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
    expect(importsMigrationSql).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE");
    expect(importsMigrationSql).toContain("TO stockroom_connector");
    expect(importsMigrationSql).toContain("REVOKE TRUNCATE");
    expect(importsMigrationSql).toContain("FROM CURRENT_USER");
    expect(importsMigrationSql).toContain("The migration owner");
    expect(importsMigrationSql).toContain("RAISE EXCEPTION");
    expect(importsMigrationSql).not.toContain("WITH CHECK (true)");
  });

  it("binds the order-imports queue as producer and consumer with retries and a dead-letter queue", () => {
    expect(wranglerConfigRaw).toContain('"binding": "ORDER_IMPORTS"');
    expect(wranglerConfigRaw).toContain('"queue": "learn-mcp-step-12-order-imports"');
    expect(wranglerConfigRaw).toContain(
      '"dead_letter_queue": "learn-mcp-step-12-order-imports-dlq"'
    );
    expect(wranglerConfigRaw).toMatch(/"max_batch_size":\s*5/);
    expect(wranglerConfigRaw).toMatch(/"max_retries":\s*5/);
    expect(wranglerConfigRaw).toMatch(/"retry_delay":\s*20/);
    expect(wranglerConfigRaw).toMatch(/"max_concurrency":\s*1/);
    expect(wranglerConfigRaw).toContain('"queue": "learn-mcp-step-12-order-imports-dlq"');
  });

  it("registers bulk_import_orders and get_import_status, and exports the queue handler", async () => {
    expect(indexSource).toContain('"bulk_import_orders"');
    expect(indexSource).toContain('"get_import_status"');
    expect(indexSource).toContain("createPostgresImportService(runner)");
    expect(indexSource).toContain("orderImports.sendBatch");
    expect(indexSource).toContain("imports: createPostgresImportService(runner)");
    expect(indexSource).toContain("async queue(batch, env)");
    expect(indexSource).toContain("handleQueueBatch(batch, env)");
    expect(indexSource).toContain("isAdminRole(ctx.role)");

    expect(orderImportsSource).toContain("recheckTenantEnvelope(env.AUTH_DB, message.envelope)");
    expect(orderImportsSource).toContain("resolveTenantRouting(");
    expect(orderImportsSource).toContain("createdBy !== message.envelope.userId");
    expect(orderImportsSource).toContain("importOrderId(message.importId, row.rowNo)");
    expect(orderImportsSource).toContain("message.retry({ delaySeconds: IMPORT_RETRY_DELAY_SECONDS })");
    expect(orderImportsSource).toContain("processDlqImportMessage");
    expect(orderImportsSource).toContain("refuseImport");

    const entry = (await import("../src/index")) as {
      default?: { queue?: unknown };
    };
    expect(typeof entry.default?.queue).toBe("function");
  });

  it("disables Hyperdrive query caching for both tiers", () => {
    for (const raw of [hyperdriveConfigRaw, enterpriseHyperdriveConfigRaw]) {
      const config = JSON.parse(raw) as {
        caching?: { disabled?: boolean };
      };
      expect(config.caching?.disabled).toBe(true);
    }
  });

  it("deploys as learn-mcp-step-12 with its own D1, KV and both Hyperdrive bindings", () => {
    expect(wranglerConfigRaw).toContain('"name": "learn-mcp-step-12"');
    expect(wranglerConfigRaw).toContain(
      '"database_name": "learn-mcp-step-12-auth"'
    );
    expect(wranglerConfigRaw).toContain('"binding": "TENANT_KV"');
    expect(wranglerConfigRaw).toContain('"binding": "HYPERDRIVE"');
    expect(wranglerConfigRaw).toContain('"binding": "HYPERDRIVE_ENTERPRISE"');
    expect(wranglerConfigRaw).toMatch(/query caching MUST stay disabled/i);
  });

  it("binds UserState as a SQLite-backed Durable Object and exports it from the main module", async () => {
    expect(wranglerConfigRaw).toContain('"name": "USER_STATE"');
    expect(wranglerConfigRaw).toContain('"class_name": "UserState"');
    expect(wranglerConfigRaw).toContain('"new_sqlite_classes"');
    expect(wranglerConfigRaw).toMatch(/"migrations":\s*\[/);

    const entry = (await import("../src/index")) as Record<string, unknown>;
    expect(typeof entry.UserState).toBe("function");
    // /mcp keeps using the stateless per-request handler; the user's draft
    // and rate limit live in the Durable Object reached by getUserState.
    expect(indexSource).toContain("createMcpHandler(() =>");
    expect(indexSource).toContain("getUserState(env, tenant)");
    expect(indexSource).not.toContain("USER_STATE.get(");
  });

  it("wires search by meaning through the AI binding and the retrieval scripts", () => {
    expect(wranglerConfigRaw).toContain('"binding": "AI"');

    const packageJson = JSON.parse(packageJsonRaw) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.["embed"]).toContain("embed-policies");
    expect(packageJson.scripts?.["eval:retrieval"]).toContain("eval-retrieval");
    expect(packageJson.scripts?.["embed"]).not.toContain("CLOUDFLARE_API_TOKEN");

    expect(indexSource).toContain('"search_sales_policy"');
    expect(indexSource).toContain('"find_products"');
    expect(indexSource).toContain('"add_policy_document"');
    expect(indexSource).toContain("readOnlyHint: true");
    expect(retrievalServiceSource).toContain(
      "only company admins can add policy documents"
    );
    expect(retrievalServiceSource).toContain("MAX_POLICY_DOCUMENT_CHARS");
    expect(indexSource).toContain("abstainMessage");
    expect(indexSource).toContain("createWorkersAiEmbedder(env.AI)");
  });

  it("adds the tenant registry and an all-tenant migration script", () => {
    expect(tenancyMigrationSql).toContain('create table if not exists "tenant"');
    expect(tenancyMigrationSql).toContain('"orgId"');
    expect(tenancyMigrationSql).toContain('"tier"');
    expect(tenancyMigrationSql).toContain('"databaseBinding"');
    expect(tenancyMigrationSql).toContain("'enterprise'");

    const packageJson = JSON.parse(packageJsonRaw) as {
      name: string;
      scripts?: Record<string, string>;
    };
    expect(packageJson.name).toBe("learn-mcp-step-12");
    expect(packageJson.scripts?.["db:migrate:tenants"]).toContain(
      "migrate-tenants"
    );
  });

  it("resolves the tenant from the verified token and re-checks membership per request", () => {
    expect(indexSource).toContain("resolveTenantContext(");
    expect(indexSource).toContain("claimsOrgId");
    expect(indexSource).toContain("User does not belong to the requested company");
    expect(tenantSource).toContain("FROM member m");
    expect(tenantSource).toContain("JOIN organization o");
    expect(tenantSource).toContain("LEFT JOIN tenant t");
    expect(tenantSource).toContain("tenantKey");
    expect(tenantSource).toContain("tenantObjectName");
    expect(tenantSource).toContain("TenantEnvelope");
  });

  it("keeps every business query in a *_queries.ts module and scoped by org_id", () => {
    const inlineBusinessSql =
      /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?(customers|categories|products|orders|order_items|company_settings|policy_documents|policy_passages|imports|import_rows)\b/i;
    expect(indexSource).not.toMatch(inlineBusinessSql);
    expect(indexSource).not.toMatch(/client\.query\s*\(\s*`/);
    expect(findInlineBusinessSql(indexSource)).toBeNull();
    expect(findInlineBusinessSql(tenantSource)).toBeNull();

    let sqlCount = 0;
    for (const [name, value] of Object.entries(salesQueries)) {
      if (name.endsWith("_SQL") && typeof value === "string") {
        sqlCount += 1;
        expect(value, `${name} must scope by org_id`).toContain("org_id");
        expect(isScopedByOrgId(value), `${name} must filter on $1`).toBe(true);
      }
    }
    for (const [name, value] of Object.entries(retrievalQueries)) {
      if (name.endsWith("_SQL") && typeof value === "string") {
        sqlCount += 1;
        expect(value, `retrieval:${name} must scope by org_id`).toContain("org_id");
        expect(
          isScopedByOrgId(value),
          `retrieval:${name} must filter on $1`
        ).toBe(true);
      }
    }
    for (const [name, value] of Object.entries(importQueries)) {
      if (name.endsWith("_SQL") && typeof value === "string") {
        sqlCount += 1;
        expect(value, `imports:${name} must scope by org_id`).toContain("org_id");
        expect(isScopedByOrgId(value), `imports:${name} must filter on $1`).toBe(true);
      }
    }
    for (const groupBy of SUMMARY_GROUP_BY) {
      sqlCount += 1;
      expect(
        SUMMARY_QUERIES[groupBy].sql,
        `SUMMARY_QUERIES.${groupBy} must scope by org_id`
      ).toContain("org_id");
    }
    expect(sqlCount).toBeGreaterThanOrEqual(45);
    expect(orderImportsSource).not.toMatch(/client\.query\s*\(\s*`/);
    expect(findInlineBusinessSql(orderImportsSource)).toBeNull();
  });

  it("catches a business query that omits the org_id predicate", () => {
    const buggy = "SELECT order_id FROM public.orders";
    expect(looksLikeBusinessQuery(buggy)).toBe(true);
    expect(isScopedByOrgId(buggy)).toBe(false);
    expect(
      isScopedByOrgId("SELECT order_id FROM public.orders WHERE org_id = $1")
    ).toBe(true);
  });

  it("sets app.tenant_id per transaction with is_local=true and never auto-seeds tools", () => {
    expect(dbSource).toContain("set_config('app.tenant_id', $1, true)");
    expect(dbSource).toContain("BEGIN");
    expect(dbSource).toContain("COMMIT");
    expect(dbSource).toContain("ROLLBACK");
    expect(dbSource).not.toMatch(
      /env\.DATABASE_URL|process\.env\.DATABASE_URL/
    );
    expect(indexSource).not.toContain("seedOrgFromDemo");
    expect(indexSource).toContain("createTenantRunner");
  });

  it("builds self-contained React widgets before dev, test, typecheck and deploy", () => {
    const packageJson = JSON.parse(packageJsonRaw) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.["build:widgets"]).toContain(
      "build-widgets"
    );
    expect(packageJson.scripts?.["predeploy"]).toContain("build:widgets");
    expect(packageJson.scripts?.["predev"]).toContain("build:widgets");
    expect(packageJson.scripts?.["pretest"]).toContain("build:widgets");
    expect(packageJson.scripts?.["pretypecheck"]).toContain("build:widgets");

    expect(widgetsSource).toContain("registerAppResource");
    expect(widgetsSource).toContain("RESOURCE_MIME_TYPE");
    expect(widgetTypesSource).toContain("ui://stockroom/orders-table.html");
    expect(widgetTypesSource).toContain("ui://stockroom/sales-chart.html");
    expect(widgetTypesSource).toContain("ui://stockroom/order-form.html");
    expect(indexSource).toContain("registerAppTool");
    expect(indexSource).toContain('"show_order_form"');
    expect(indexSource).toContain("registerWidgetResources(server)");
    expect(indexSource).toContain("WIDGET_RESOURCE_URIS.ordersTable");
    expect(indexSource).toContain("WIDGET_RESOURCE_URIS.salesChart");
    expect(indexSource).toContain("WIDGET_RESOURCE_URIS.orderForm");
  });

  it("uses standard MCP Apps APIs only, with React, theming, callbacks and no unsafe HTML", () => {
    for (const source of [
      ordersTableSource,
      salesChartSource,
      orderFormSource,
      widgetUiSource,
    ]) {
      expect(source).not.toContain("window.openai");
      expect(source).not.toContain("dangerouslySetInnerHTML");
      expect(source).not.toContain("innerHTML");
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/claude|chatgpt/i);
    }
    expect(widgetUiSource).toContain("useHostStyles");
    expect(widgetUiSource).toContain("@modelcontextprotocol/ext-apps/react");
    expect(widgetUiSource).toContain("safeAreaInsets");
    expect(ordersTableSource).toContain("callServerTool");
    expect(orderFormSource).toContain("callServerTool");
    expect(orderFormSource).toContain('name: "create_order"');
    expect(orderFormSource).toContain("sendMessage");
    expect(orderFormSource).toContain("aria-label");
    expect(salesChartSource).toContain("aria-label");
  });

  it("logs only Postgres error codes, never error messages or rows", () => {
    expect(indexSource).toContain("postgres error code=");
    expect(dbSource).toContain("postgres error code=");
    expect(indexSource).toContain("org:${ctx.orgId}");
    expect(dbSource).toContain("org:${orgId}");
    expect(indexSource).not.toMatch(/console\.(?:error|log)\(\s*err\s*\)/);
    expect(dbSource).not.toMatch(/console\.(?:error|log)\(\s*err\s*\)/);
    expect(indexSource).not.toMatch(/\$\{err\}/);
    expect(dbSource).not.toMatch(/\$\{err\}/);
    expect(indexSource).not.toContain("JSON.stringify(err)");
  });
});

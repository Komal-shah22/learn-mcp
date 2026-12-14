/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import rlsMigrationSql from "../db/migrations/005_rls_and_connector_role.sql?raw";
import hyperdriveConfigRaw from "../hyperdrive.json?raw";
import wranglerConfigRaw from "../wrangler.jsonc?raw";
import { isScopedByOrgId, looksLikeBusinessQuery } from "../db/query-check";
import dbSource from "../src/db.ts?raw";
import indexSource from "../src/index.ts?raw";
import { createProductionSalesServer } from "../src/index";
import * as salesQueries from "../src/sales-queries";
import {
  parseCursor,
  SUMMARY_GROUP_BY,
  SUMMARY_QUERIES,
} from "../src/sales-queries";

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

describe("learn-mcp-step-06 production Neon & RLS server", () => {
  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("exposes list_orders, get_sales_summary, create_order, and list_company_members", async () => {
    const handler = createMcpHandler(() =>
      createProductionSalesServer(
        { userId: "user-1", orgId: "demo-org", role: "admin" },
        "postgresql://unused:unused@localhost:5432/unused",
        env.AUTH_DB
      )
    );

    const req = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const res = await parseMcpResponse(
      await handler(req, env, {} as ExecutionContext)
    );
    const names = res.result?.tools?.map((t) => t.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining([
        "list_orders",
        "get_sales_summary",
        "create_order",
        "list_company_members",
      ])
    );
  });

  it("forces RLS on all 5 business tables with USING and WITH CHECK", () => {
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

    expect(rlsMigrationSql).toContain(
      "USING (org_id = current_setting('app.tenant_id', true))"
    );
    expect(rlsMigrationSql).toContain(
      "WITH CHECK (org_id = current_setting('app.tenant_id', true))"
    );
    // A planted bug would look like WITH CHECK (true), which must never be in
    // the committed migration.
    expect(rlsMigrationSql).not.toContain("WITH CHECK (true)");
  });

  it("disables Hyperdrive query caching", () => {
    const config = JSON.parse(hyperdriveConfigRaw) as {
      caching?: { disabled?: boolean };
    };
    expect(config.caching?.disabled).toBe(true);
  });

  it("deploys as learn-mcp-step-06 with its own D1 database and HYPERDRIVE binding", () => {
    expect(wranglerConfigRaw).toContain('"name": "learn-mcp-step-06"');
    expect(wranglerConfigRaw).toContain(
      '"database_name": "learn-mcp-step-06-auth"'
    );
    expect(wranglerConfigRaw).toContain('"binding": "HYPERDRIVE"');
    expect(wranglerConfigRaw).toMatch(/query caching MUST stay disabled/i);
  });

  it("pages with a stable keyset cursor and filters by product", () => {
    expect(salesQueries.LIST_ORDERS_SQL).toContain(
      "oi_filter.product_id = $5"
    );
    expect(salesQueries.LIST_ORDERS_SQL).toContain(
      "(o.order_date, o.order_id) < ($7::date, $8::text)"
    );
    expect(salesQueries.LIST_ORDERS_SQL).toContain(
      "ORDER BY o.order_date DESC, o.order_id DESC"
    );
  });

  it("query check catches a business query that omits org_id", () => {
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
    expect((indexSource.match(/forTenant\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("keeps every business query in sales-queries.ts and scoped by org_id", () => {
    const inlineBusinessSql =
      /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?(customers|categories|products|orders|order_items)\b/i;
    expect(indexSource).not.toMatch(inlineBusinessSql);
    expect(indexSource).not.toMatch(/client\.query\s*\(\s*`/);

    let sqlCount = 0;
    for (const [name, value] of Object.entries(salesQueries)) {
      if (name.endsWith("_SQL") && typeof value === "string") {
        sqlCount += 1;
        expect(value, `${name} must scope by org_id`).toContain("org_id");
      }
    }
    for (const groupBy of SUMMARY_GROUP_BY) {
      sqlCount += 1;
      expect(
        SUMMARY_QUERIES[groupBy].sql,
        `SUMMARY_QUERIES.${groupBy} must scope by org_id`
      ).toContain("org_id");
    }
    expect(sqlCount).toBeGreaterThanOrEqual(8);
  });

  it("returns the same not-found wording for missing and other-company rows", () => {
    expect(indexSource).toContain("Customer not found for this company.");
    expect(indexSource).toContain("Product not found for this company.");
    expect(indexSource).not.toMatch(/don't have access|no access|permission denied/i);
  });

  it("logs only Postgres error codes, never error messages or rows", () => {
    expect(indexSource).toContain("postgres error code=");
    expect(dbSource).toContain("postgres error code=");
    expect(indexSource).not.toMatch(/console\.(?:error|log)\(\s*err\s*\)/);
    expect(dbSource).not.toMatch(/console\.(?:error|log)\(\s*err\s*\)/);
    expect(indexSource).not.toMatch(/\$\{err\}/);
    expect(dbSource).not.toMatch(/\$\{err\}/);
    expect(indexSource).not.toContain("JSON.stringify(err)");
  });

  it("parses opaque cursor values and rejects malformed cursors", () => {
    expect(parseCursor("2026-01-12|ORD-1001")).toEqual({
      date: "2026-01-12",
      id: "ORD-1001",
    });
    expect(parseCursor("not-a-cursor")).toBeNull();
    expect(parseCursor("2026-01-12|")).toBeNull();
    expect(parseCursor("2026-02-30|ORD-1001")).toBeNull();
    expect(parseCursor(undefined)).toBeNull();
  });
});

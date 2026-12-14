/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import rlsMigrationSql from "../db/migrations/005_rls_and_connector_role.sql?raw";
import settingsMigrationSql from "../db/migrations/006_company_settings.sql?raw";
import tenancyMigrationSql from "../migrations/0002_tenancy.sql?raw";
import enterpriseHyperdriveConfigRaw from "../hyperdrive-enterprise.json?raw";
import hyperdriveConfigRaw from "../hyperdrive.json?raw";
import packageJsonRaw from "../package.json?raw";
import wranglerConfigRaw from "../wrangler.jsonc?raw";
import { findInlineBusinessSql, isScopedByOrgId, looksLikeBusinessQuery } from "../db/query-check";
import dbSource from "../src/db.ts?raw";
import indexSource from "../src/index.ts?raw";
import tenantSource from "../src/tenant.ts?raw";
import * as salesQueries from "../src/sales-queries";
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

describe("learn-mcp-step-07 multi-tenant server", () => {
  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("forces RLS on all 6 business tables with USING and WITH CHECK", () => {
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
  });

  it("disables Hyperdrive query caching for both tiers", () => {
    for (const raw of [hyperdriveConfigRaw, enterpriseHyperdriveConfigRaw]) {
      const config = JSON.parse(raw) as {
        caching?: { disabled?: boolean };
      };
      expect(config.caching?.disabled).toBe(true);
    }
  });

  it("deploys as learn-mcp-step-07 with its own D1, KV and both Hyperdrive bindings", () => {
    expect(wranglerConfigRaw).toContain('"name": "learn-mcp-step-07"');
    expect(wranglerConfigRaw).toContain(
      '"database_name": "learn-mcp-step-07-auth"'
    );
    expect(wranglerConfigRaw).toContain('"binding": "TENANT_KV"');
    expect(wranglerConfigRaw).toContain('"binding": "HYPERDRIVE"');
    expect(wranglerConfigRaw).toContain('"binding": "HYPERDRIVE_ENTERPRISE"');
    expect(wranglerConfigRaw).toMatch(/query caching MUST stay disabled/i);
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
    expect(packageJson.name).toBe("learn-mcp-step-07");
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

  it("keeps every business query in sales-queries.ts and scoped by org_id", () => {
    const inlineBusinessSql =
      /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?(customers|categories|products|orders|order_items|company_settings)\b/i;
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
    for (const groupBy of SUMMARY_GROUP_BY) {
      sqlCount += 1;
      expect(
        SUMMARY_QUERIES[groupBy].sql,
        `SUMMARY_QUERIES.${groupBy} must scope by org_id`
      ).toContain("org_id");
    }
    expect(sqlCount).toBeGreaterThanOrEqual(8);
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

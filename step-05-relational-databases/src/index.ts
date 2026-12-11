import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { renderConsentPage, renderLoginPage } from "./auth-pages";
import { seedOrgFromDemo, withPgClient } from "./db";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUERIES,
  DESIGN_COMPARISONS,
  NORMALIZED_SCHEMA_DESCRIPTION,
  QUESTION_QUERIES,
} from "./sales-queries";

interface TenantContext {
  userId: string;
  orgId: string;
  role: string;
}

async function resolveTenantContext(
  db: D1Database,
  userId: string,
  tokenOrgId?: string
): Promise<TenantContext | null> {
  const query = tokenOrgId
    ? db
        .prepare(
          "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
        )
        .bind(userId, tokenOrgId)
    : db
        .prepare(
          "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
        )
        .bind(userId);

  const row = await query.first<{ organizationId: string; role: string }>();
  if (!row) return null;

  return {
    userId,
    orgId: row.organizationId,
    role: row.role,
  };
}

export function createSalesServer(
  tenant: TenantContext,
  databaseUrl: string,
  authDb: D1Database
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Return the normalized 3NF Postgres schema (tables, columns, composite primary keys, foreign keys, checks, and design notes). Call this when the user asks how the sales database is structured or how normal forms were applied.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tableSummary = NORMALIZED_SCHEMA_DESCRIPTION.tables
        .map(
          (t) =>
            `- ${t.name} (PK: ${t.primaryKey.join(", ")}): ${t.columns.join(", ")}`
        )
        .join("\n");

      return {
        content: [
          {
            type: "text" as const,
            text: `Stockroom 3NF Sales Schema:\n${tableSummary}`,
          },
        ],
        structuredContent: NORMALIZED_SCHEMA_DESCRIPTION,
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Answer a Stockroom sales question for the signed-in user's company using a fixed, parameterized SQL query on Neon Postgres. Never accepts arbitrary SQL.",
      inputSchema: {
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named business question to run: monthly_revenue, top_products_by_revenue, top_products_by_units, best_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, recent_orders, or order_status_breakdown."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum rows to return (1-25, default 10)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const spec = QUESTION_QUERIES[question];

      const rows = await withPgClient(databaseUrl, async (client) => {
        await seedOrgFromDemo(client, tenant.orgId);
        const params = spec.usesLimit ? [tenant.orgId, limit] : [tenant.orgId];
        const result = await client.query(spec.sql, params);
        return result.rows;
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `${spec.description} Returned ${rows.length} row(s):\n${JSON.stringify(rows, null, 2)}`,
          },
        ],
        structuredContent: {
          question,
          description: spec.description,
          rowCount: rows.length,
          rows,
        },
      };
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs. Normalized Design",
      description:
        "Run the same question against the unnormalized staging.flat_sales spreadsheet and the normalized 3NF tables to show anomalies such as conflicting customer cities, multi-product cells, and price drift.",
      inputSchema: {
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .default("customer_cities")
          .describe(
            "Comparison to run: customer_cities, monthly_revenue, or product_prices."
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      const spec = COMPARISON_QUERIES[comparison];

      const { flatRows, normalizedRows } = await withPgClient(
        databaseUrl,
        async (client) => {
          await seedOrgFromDemo(client, tenant.orgId);
          const [flatRes, normRes] = await Promise.all([
            client.query(spec.flatSql, [tenant.orgId]),
            client.query(spec.normalizedSql, [tenant.orgId]),
          ]);
          return {
            flatRows: flatRes.rows,
            normalizedRows: normRes.rows,
          };
        }
      );

      return {
        content: [
          {
            type: "text" as const,
            text:
              `${spec.explanation}\n\n` +
              `Flat (staging.flat_sales): ${JSON.stringify(flatRows, null, 2)}\n\n` +
              `Normalized (3NF): ${JSON.stringify(normalizedRows, null, 2)}`,
          },
        ],
        structuredContent: {
          comparison,
          explanation: spec.explanation,
          flatRows,
          normalizedRows,
        },
      };
    }
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members (Admin Only)",
      description:
        "List all members and their roles in your current company. Restricted to company admins.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Forbidden (403): only company admins can list company members. Your current role is "${tenant.role}".`,
            },
          ],
        };
      }

      const result = await authDb
        .prepare(
          `SELECT u.id as userId, u.name as name, u.email as email, m.role as role
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ?
           ORDER BY m.createdAt ASC`
        )
        .bind(tenant.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();

      const members = result.results ?? [];

      return {
        content: [
          {
            type: "text" as const,
            text:
              members.length === 0
                ? "No members found in this company."
                : `Company members (${members.length}):\n` +
                  members
                    .map((m) => `- ${m.name} (${m.email}) — role: ${m.role}`)
                    .join("\n"),
          },
        ],
        structuredContent: {
          organizationId: tenant.orgId,
          members,
        },
      };
    }
  );

  return server;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const auth = createAuth(env, url.origin);

    if (url.pathname === "/login") {
      return renderLoginPage(url.search);
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url.searchParams);
    }

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const protectedHandler = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId = claims.sub;
          if (!userId) {
            return Response.json(
              { error: "invalid_token", error_description: "Token missing sub claim" },
              { status: 401 }
            );
          }

          const tokenOrgId =
            typeof claims.org_id === "string"
              ? claims.org_id
              : typeof claims.organization_id === "string"
                ? claims.organization_id
                : undefined;

          const tenant = await resolveTenantContext(
            env.AUTH_DB,
            userId,
            tokenOrgId
          );

          if (!tenant) {
            return Response.json(
              {
                error: "forbidden",
                error_description: "User does not belong to an active company.",
              },
              { status: 403 }
            );
          }

          const mcpHandler = createMcpHandler(() =>
            createSalesServer(tenant, env.DATABASE_URL, env.AUTH_DB)
          );

          return mcpHandler(authedRequest, env, ctx);
        },
        {
          resource: `${(env.BETTER_AUTH_URL || url.origin).replace(/\/$/, "")}/mcp`,
        }
      );

      return protectedHandler(request);
    }

    if (url.pathname === "/") {
      return Response.json({
        name: "learn-mcp-step-05",
        status: "ok",
        mcpEndpoint: "/mcp",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

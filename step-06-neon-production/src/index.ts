import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { renderConsentPage, renderLoginPage } from "./auth-pages";
import { forTenant, getConnectionString } from "./db";
import {
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  CREATE_ORDER_SELECT_CUSTOMER_SQL,
  CREATE_ORDER_SELECT_PRODUCTS_SQL,
  encodeCursor,
  isValidIsoDate,
  LIST_ORDERS_SQL,
  ORDER_STATUSES,
  parseCursor,
  SUMMARY_GROUP_BY,
  SUMMARY_QUERIES,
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

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Logs only the Postgres error code, never messages or parameters. A Postgres
 * message can contain row values, and Worker logs are shared.
 */
function logToolFailure(tool: string, err: unknown): void {
  const code =
    err && typeof err === "object" && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  console.error(
    `${tool}: postgres error code=${typeof code === "string" ? code : "unknown"}`
  );
}

export function createProductionSalesServer(
  tenant: TenantContext,
  connectionString: string,
  authDb: D1Database
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  server.registerTool(
    "list_orders",
    {
      title: "List Orders (Paginated)",
      description:
        "List Stockroom orders for the signed-in company with optional date range, customer, product, and status filters plus cursor pagination. Returns short order summaries to fit the model context.",
      inputSchema: {
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format")
          .optional()
          .describe("Optional inclusive start date (YYYY-MM-DD)."),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format")
          .optional()
          .describe("Optional inclusive end date (YYYY-MM-DD)."),
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional customer ID filter (e.g. 'cust-1')."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional product ID filter (e.g. 'prod-1')."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe("Optional order status filter: paid, pending, or cancelled."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Pagination cursor returned by a previous list_orders call."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Page size (1-25, default 10)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ startDate, endDate, customerId, productId, status, cursor, limit }) => {
      const parsedCursor = parseCursor(cursor);
      if (cursor && !parsedCursor) {
        return toolError(
          "Invalid cursor. Call list_orders again without a cursor to start from the first page."
        );
      }
      if (startDate && endDate && startDate > endDate) {
        return toolError(
          "startDate must be on or before endDate. Adjust the dates and try again."
        );
      }
      if (
        (startDate && !isValidIsoDate(startDate)) ||
        (endDate && !isValidIsoDate(endDate))
      ) {
        return toolError(
          "Dates must be real calendar dates in YYYY-MM-DD format. Adjust the dates and try again."
        );
      }

      try {
        const rows = await forTenant(
          connectionString,
          tenant.orgId,
          async (client) => {
            const res = await client.query<{
              order_id: string;
              order_date: string;
              status: string;
              customer_id: string;
              customer_name: string;
              total: number;
            }>(LIST_ORDERS_SQL, [
              tenant.orgId,
              startDate ?? null,
              endDate ?? null,
              customerId ?? null,
              productId ?? null,
              status ?? null,
              parsedCursor?.date ?? null,
              parsedCursor?.id ?? null,
              limit + 1,
            ]);
            return res.rows;
          }
        );

        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page.at(-1);
        const nextCursor =
          hasMore && last ? encodeCursor(last.order_date, last.order_id) : null;

        return {
          content: [
            {
              type: "text" as const,
              text:
                page.length === 0
                  ? "No orders matched those filters."
                  : `Returned ${page.length} order(s):\n` +
                    page
                      .map(
                        (o) =>
                          `- ${o.order_id} | ${o.order_date} | ${o.customer_name} | ${o.status} | $${o.total.toFixed(2)}`
                      )
                      .join("\n"),
            },
          ],
          structuredContent: {
            orders: page,
            count: page.length,
            hasMore,
            nextCursor,
          },
        };
      } catch (err) {
        logToolFailure("list_orders", err);
        return toolError(
          "list_orders could not read orders right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Get aggregated Stockroom sales totals grouped by month, product, or customer for the signed-in company.",
      inputSchema: {
        groupBy: z
          .enum(SUMMARY_GROUP_BY)
          .default("month")
          .describe("How to group totals: 'month', 'product', or 'customer'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum summary rows to return (1-25, default 10)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, limit }) => {
      const spec = SUMMARY_QUERIES[groupBy];

      try {
        const rows = await forTenant(
          connectionString,
          tenant.orgId,
          async (client) => {
            const res = await client.query(spec.sql, [tenant.orgId, limit]);
            return res.rows;
          }
        );

        return {
          content: [
            {
              type: "text" as const,
              text: `${spec.description}\n${JSON.stringify(rows, null, 2)}`,
            },
          ],
          structuredContent: {
            groupBy,
            description: spec.description,
            rows,
          },
        };
      } catch (err) {
        logToolFailure("get_sales_summary", err);
        return toolError(
          "get_sales_summary could not read sales totals right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new Stockroom order and its line items inside a single database transaction, copying each product's current catalog price into unit_price_cents.",
      inputSchema: {
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("Customer ID (e.g. 'cust-1')."),
        status: z
          .enum(["pending", "paid"])
          .default("pending")
          .describe("Initial order status: 'pending' (default) or 'paid'."),
        items: z
          .array(
            z
              .object({
                productId: z.string().trim().min(1).max(64),
                quantity: z.number().int().min(1).max(10000),
              })
              .strict()
          )
          .min(1, "At least one line item is required")
          .max(20, "Maximum 20 line items per order")
          .describe("Line items with productId and positive integer quantity."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, status, items }) => {
      const productIds = items.map((item) => item.productId);
      if (new Set(productIds).size !== productIds.length) {
        return toolError(
          "Each product may appear only once per order. Combine duplicate lines into one quantity."
        );
      }

      try {
        const result = await forTenant(
          connectionString,
          tenant.orgId,
          async (client) => {
            const custRes = await client.query<{
              customer_id: string;
              name: string;
            }>(CREATE_ORDER_SELECT_CUSTOMER_SQL, [tenant.orgId, customerId]);
            const customer = custRes.rows[0];
            if (!customer) {
              return {
                ok: false as const,
                message: "Customer not found for this company.",
              };
            }

            const uniqueProductIds = [...new Set(productIds)];
            const prodRes = await client.query<{
              product_id: string;
              name: string;
              catalog_price_cents: number;
            }>(CREATE_ORDER_SELECT_PRODUCTS_SQL, [
              tenant.orgId,
              uniqueProductIds,
            ]);

            const productMap = new Map(
              prodRes.rows.map((p) => [p.product_id, p])
            );
            for (const item of items) {
              if (!productMap.has(item.productId)) {
                return {
                  ok: false as const,
                  message: "Product not found for this company.",
                };
              }
            }

            const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            const orderDate = new Date().toISOString().slice(0, 10);

            await client.query(CREATE_ORDER_INSERT_ORDER_SQL, [
              tenant.orgId,
              orderId,
              customerId,
              orderDate,
              status,
            ]);

            let totalCents = 0;
            const insertedItems = [];
            for (let idx = 0; idx < items.length; idx++) {
              const item = items[idx];
              const prod = productMap.get(item.productId);
              if (!prod) {
                // The pre-check above should make this unreachable. Throw so the
                // transaction rolls back instead of committing a header with no
                // matching line item.
                throw new Error("product disappeared during create_order");
              }

              const lineNo = idx + 1;
              await client.query(CREATE_ORDER_INSERT_ITEM_SQL, [
                tenant.orgId,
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
              ok: true as const,
              order: {
                orderId,
                orderDate,
                status,
                customerId: customer.customer_id,
                customerName: customer.name,
                total: Number((totalCents / 100).toFixed(2)),
                items: insertedItems,
              },
            };
          }
        );

        if (!result.ok) {
          return toolError(result.message);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Created order ${result.order.orderId} for ${result.order.customerName} (${result.order.status}) — total $${result.order.total.toFixed(2)}.`,
            },
          ],
          structuredContent: { order: result.order },
        };
      } catch (err) {
        logToolFailure("create_order", err);
        return toolError(
          "create_order could not save the order. The transaction was rolled back, so no changes were made. Please try again."
        );
      }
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
              {
                error: "invalid_token",
                error_description: "Token missing sub claim",
              },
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

          const connectionString = getConnectionString(env);
          const mcpHandler = createMcpHandler(() =>
            createProductionSalesServer(tenant, connectionString, env.AUTH_DB)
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
        name: "learn-mcp-step-06",
        status: "ok",
        mcpEndpoint: "/mcp",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

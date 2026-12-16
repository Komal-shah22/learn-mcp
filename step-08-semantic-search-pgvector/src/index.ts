import { requireMcpAuth } from "@better-auth/mcp";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import {
  renderAcceptInvitationPage,
  renderConsentPage,
  renderLoginPage,
  renderMessagePage,
} from "./auth-pages";
import { createTenantRunner } from "./db";
import { createD1DirectoryService, type DirectoryService } from "./directory-service";
import {
  EmbeddingError,
  createTestEmbedder,
  createWorkersAiEmbedder,
} from "./embedding";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";
import { acceptInvitation, findInvitationById } from "./invitations";
import { abstainMessage, PolicyDocumentError } from "./retrieval-core";
import {
  createRetrievalService,
  DEFAULT_MIN_SIMILARITY,
  TEST_MIN_SIMILARITY,
  type RetrievalService,
} from "./retrieval-service";
import {
  createPostgresSalesService,
  type SalesService,
} from "./sales-service";
import {
  isValidIsoDate,
  ORDER_STATUSES,
  parseCursor,
  SUMMARY_GROUP_BY,
} from "./sales-queries";
import {
  createPostgresSettingsService,
  type SettingsService,
} from "./settings-service";
import {
  resolveTenantContext,
  type TenantContext,
} from "./tenant";

export interface ServerDeps {
  ctx: TenantContext;
  authDb: D1Database;
  sales: SalesService;
  settings: SettingsService;
  directory: DirectoryService;
  retrieval: RetrievalService;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function knownToolError(err: unknown, fallback: string) {
  if (
    err instanceof ForbiddenError ||
    err instanceof NotFoundError ||
    err instanceof ConflictError ||
    err instanceof PolicyDocumentError ||
    err instanceof EmbeddingError
  ) {
    return toolError(err.message);
  }
  return toolError(fallback);
}

/**
 * Logs only the Postgres error code, never messages or parameters. A Postgres
 * message can contain row values, and Worker logs are shared.
 */
function logToolFailure(ctx: TenantContext, tool: string, err: unknown): void {
  const code =
    err && typeof err === "object" && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  console.error(
    `org:${ctx.orgId} ${tool}: postgres error code=${typeof code === "string" ? code : "unknown"}`
  );
}

function privateContent<T extends Record<string, unknown>>(value: T): T & {
  cacheScope: "private";
} {
  // Results that depend on the caller must not be shared by a cache.
  return { ...value, cacheScope: "private" };
}

export function createMultiTenantSalesServer(deps: ServerDeps): McpServer {
  const { ctx, sales, settings, directory, retrieval } = deps;
  const server = new McpServer({
    name: "learn-mcp-step-08",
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
        const page = await sales.listOrders(ctx, {
          startDate,
          endDate,
          customerId,
          productId,
          status,
          cursor: parsedCursor,
          limit,
        });

        return {
          content: [
            {
              type: "text" as const,
              text:
                page.orders.length === 0
                  ? "No orders matched those filters."
                  : `Returned ${page.orders.length} order(s):\n` +
                    page.orders
                      .map(
                        (o) =>
                          `- ${o.order_id} | ${o.order_date} | ${o.customer_name} | ${o.status} | $${o.total.toFixed(2)}`
                      )
                      .join("\n"),
            },
          ],
          structuredContent: privateContent({
            orders: page.orders,
            count: page.orders.length,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "list_orders", err);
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
      try {
        const summary = await sales.getSalesSummary(ctx, { groupBy, limit });
        return {
          content: [
            {
              type: "text" as const,
              text: `${summary.description}\n${JSON.stringify(summary.rows, null, 2)}`,
            },
          ],
          structuredContent: privateContent({
            groupBy: summary.groupBy,
            description: summary.description,
            rows: summary.rows,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "get_sales_summary", err);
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
        const result = await sales.createOrder(ctx, {
          customerId,
          status,
          items,
        });

        if (!result.ok) {
          return toolError(
            result.reason === "customer_not_found"
              ? "Customer not found for this company."
              : "Product not found for this company."
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Created order ${result.order.orderId} for ${result.order.customerName} (${result.order.status}) â€” total $${result.order.total.toFixed(2)}.`,
            },
          ],
          structuredContent: privateContent({ order: result.order }),
        };
      } catch (err) {
        logToolFailure(ctx, "create_order", err);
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
      try {
        const members = await directory.listMembers(ctx);
        return {
          content: [
            {
              type: "text" as const,
              text:
                members.length === 0
                  ? "No members found in this company."
                  : `Company members (${members.length}):\n` +
                    members
                      .map((m) => `- ${m.name} (${m.email}) â€” role: ${m.role}`)
                      .join("\n"),
            },
          ],
          structuredContent: privateContent({
            organizationId: ctx.orgId,
            members,
          }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "list_company_members could not read members right now. Please try again."
        );
      }
    }
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List the companies you belong to, your role in each, and which company this connection is using. To work in another company, reconnect to the server and choose that company; no tool can change the company a token speaks for.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const companies = await directory.listMyCompanies(ctx);
        const text =
          companies.length === 0
            ? "You do not belong to any company."
            : `You belong to ${companies.length} company/companies:\n` +
              companies
                .map(
                  (c) =>
                    `- ${c.name} (${c.orgId}) â€” role: ${c.role}, tier: ${c.tier}${
                      c.isCurrent ? " â€” current connection" : ""
                    }`
                )
                .join("\n") +
              "\n\nTo work in another company, reconnect to this MCP server and choose that company. No tool changes the company a token speaks for.";

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: privateContent({ companies }),
        };
      } catch (err) {
        logToolFailure(ctx, "list_my_companies", err);
        return toolError(
          "list_my_companies could not read your companies right now. Please try again."
        );
      }
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read the signed-in company's currency, fiscal year start month, and sales threshold. Settings are cached per company for at most 60 seconds.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const companySettings = await settings.get(ctx);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Company settings for ${ctx.orgName}:\n` +
                `- currency: ${companySettings.currency}\n` +
                `- fiscal year starts in month: ${companySettings.fiscalYearStartMonth}\n` +
                `- sales threshold: $${(companySettings.salesThresholdCents / 100).toFixed(2)}`,
            },
          ],
          structuredContent: privateContent({ settings: companySettings }),
        };
      } catch (err) {
        logToolFailure(ctx, "get_company_settings", err);
        return toolError(
          "get_company_settings could not read company settings right now. Please try again."
        );
      }
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings (Admin Only)",
      description:
        "Update the signed-in company's currency, fiscal year start month, or sales threshold. Restricted to company admins. The per-company settings cache is cleared immediately.",
      inputSchema: {
        currency: z
          .string()
          .trim()
          .regex(/^[A-Za-z]{3}$/, "Use a three-letter currency code such as USD")
          .optional()
          .describe("Three-letter ISO currency code, e.g. 'USD'."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year starts, 1-12."),
        salesThresholdCents: z
          .number()
          .int()
          .min(0)
          .max(1_000_000_000_00)
          .optional()
          .describe("Sales threshold in cents (non-negative integer)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (
        input.currency === undefined &&
        input.fiscalYearStartMonth === undefined &&
        input.salesThresholdCents === undefined
      ) {
        return toolError(
          "Provide at least one setting to update: currency, fiscalYearStartMonth, or salesThresholdCents."
        );
      }

      try {
        const updated = await settings.update(ctx, input);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Updated company settings for ${ctx.orgName}:\n` +
                `- currency: ${updated.currency}\n` +
                `- fiscal year starts in month: ${updated.fiscalYearStartMonth}\n` +
                `- sales threshold: $${(updated.salesThresholdCents / 100).toFixed(2)}`,
            },
          ],
          structuredContent: privateContent({ settings: updated }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "update_company_settings could not save the settings. No changes were made; please try again."
        );
      }
    }
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member (Admin Only)",
      description:
        "Create a pending invitation for an email address to join the signed-in company. Restricted to company admins. This server sends no email: share the returned acceptance link, and the invitee accepts it after signing in with the invited address.",
      inputSchema: {
        email: z
          .string()
          .trim()
          .email("Use a valid email address")
          .max(254)
          .describe("Email address of the person to invite."),
        role: z
          .enum(["member", "admin"])
          .default("member")
          .describe("Role for the invited person: 'member' (default) or 'admin'."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      try {
        const invitation = await directory.inviteMember(ctx, { email, role });
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Invitation created for ${invitation.email} with the ${invitation.role} role.\n` +
                `No email is sent. Share this link: ${invitation.acceptUrl}\n` +
                `It expires ${invitation.expiresAt}.`,
            },
          ],
          structuredContent: privateContent({ invitation }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "invite_member could not create the invitation. No changes were made; please try again."
        );
      }
    }
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member (Admin Only)",
      description:
        "Remove a member from the signed-in company by email. Restricted to company admins. The removed member loses access on their next request because membership is re-checked every time.",
      inputSchema: {
        email: z
          .string()
          .trim()
          .email("Use a valid email address")
          .max(254)
          .describe("Email address of the member to remove."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      try {
        const removed = await directory.removeMember(ctx, { email });
        return {
          content: [
            {
              type: "text" as const,
              text: `Removed ${removed.email} from ${ctx.orgName}. Their next request will be refused.`,
            },
          ],
          structuredContent: privateContent({ removed: removed.email }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "remove_member could not remove the member. No changes were made; please try again."
        );
      }
    }
  );

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search the signed-in company's sales policy documents by meaning with pgvector. Returns up to three passages, each with its document and line so you can cite it. If nothing is close enough it abstains: say plainly that the company's policies do not cover the question and suggest asking a manager; do not guess.",
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("The policy question, in the user's own words."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(3)
          .describe("Maximum passages to return (1-3, default 3)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await retrieval.searchPolicy(ctx, query, limit);

        if (result.abstained) {
          return {
            content: [{ type: "text" as const, text: abstainMessage(result.threshold) }],
            structuredContent: privateContent({
              abstained: true,
              threshold: result.threshold,
              model: result.model,
              passages: [],
            }),
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Found ${result.passages.length} policy passage(s). Cite the document and line in your answer:\n` +
                result.passages
                  .map(
                    (passage) =>
                      `- ${passage.documentId} line ${passage.line} (${passage.title}, similarity ${passage.similarity.toFixed(3)}): ${passage.content}`
                  )
                  .join("\n"),
            },
          ],
          structuredContent: privateContent({
            abstained: false,
            threshold: result.threshold,
            model: result.model,
            passages: result.passages,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "search_sales_policy", err);
        return toolError(
          "search_sales_policy could not search the policies right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning",
      description:
        "Find products in the signed-in company's catalog by meaning from their descriptions, for questions such as 'something for keeping vaccines cold'. Returns the closest products with their IDs and descriptions; cite the product you use.",
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("What the user is looking for, in their own words."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5)
          .default(3)
          .describe("Maximum products to return (1-5, default 3)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await retrieval.findProducts(ctx, query, limit);

        if (result.matches.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "No product in this company's catalog is close enough to that description. Say plainly that the catalog does not appear to have it.",
              },
            ],
            structuredContent: privateContent({
              matches: [],
              threshold: result.threshold,
              model: result.model,
            }),
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Closest products (cite the product you use):\n` +
                result.matches
                  .map(
                    (match) =>
                      `- ${match.productId}: ${match.name} (similarity ${match.similarity.toFixed(3)}) — ${match.description}`
                  )
                  .join("\n"),
            },
          ],
          structuredContent: privateContent({
            matches: result.matches,
            threshold: result.threshold,
            model: result.model,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "find_products", err);
        return toolError(
          "find_products could not search the catalog right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document (Admin Only)",
      description:
        "Replace one of the signed-in company's policy documents. The document is split into one passage per rule line, embedded with the same model as search, and stored in one transaction. Restricted to company admins. The previous version of the same documentId is replaced.",
      inputSchema: {
        documentId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
            "Use a slug such as 'discounts' (letters, numbers, dot, dash, underscore)"
          )
          .describe("Stable document slug, e.g. 'discounts'. Reusing it replaces that document."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Human-readable document title, e.g. 'Discount Policy'."),
        content: z
          .string()
          .min(1)
          .max(20_000)
          .describe(
            "The document text. Put one rule on each line; headings starting with # are allowed and are not passages."
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      try {
        const result = await retrieval.addPolicyDocument(ctx, {
          documentId,
          title,
          content,
        });
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Saved policy document "${result.title}" (${result.documentId}) with ` +
                `${result.passageCount} passage(s). The previous version, if any, was replaced.`,
            },
          ],
          structuredContent: privateContent({ document: result }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "add_policy_document could not save the document. No changes were made; please try again."
        );
      }
    }
  );

  // --- Resources ---

  server.registerResource(
    "sales-order",
    new ResourceTemplate("order://{orderId}", {
      list: async () => {
        const page = await sales.listOrders(ctx, { limit: 25 });
        return {
          resources: page.orders.map((order) => ({
            uri: `order://${order.order_id}`,
            name: `Order ${order.order_id}`,
            description: `${order.customer_name} â€” ${order.status} â€” $${order.total.toFixed(2)}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Stockroom Order",
      description:
        "Read-only Stockroom order addressed by order://{orderId}, scoped to the signed-in company.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const orderId = String(variables.orderId ?? "").trim();
      if (!orderId) throw new ResourceNotFoundError(uri.href);

      const order = await sales.getOrder(ctx, orderId);
      if (!order) {
        // The same error for a missing ID and another company's real ID.
        throw new ResourceNotFoundError(uri.href);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text:
              `Order: ${order.order_id}\n` +
              `Date: ${order.order_date}\n` +
              `Customer: ${order.customer_name} (${order.customer_id})\n` +
              `Status: ${order.status}\n` +
              `Total: $${order.total.toFixed(2)}\n` +
              `Items:\n` +
              order.items
                .map(
                  (item) =>
                    `- line ${item.line_no}: ${item.product_name} x${item.quantity} @ $${(item.unit_price_cents / 100).toFixed(2)}`
                )
                .join("\n"),
          },
        ],
      };
    }
  );

  return server;
}

function claimsOrgId(claims: Record<string, unknown>): string | undefined {
  if (typeof claims.org_id === "string") return claims.org_id;
  if (typeof claims.organization_id === "string") return claims.organization_id;
  if (typeof claims.activeOrganizationId === "string") {
    return claims.activeOrganizationId;
  }
  return undefined;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = (env.BETTER_AUTH_URL || url.origin).replace(/\/$/, "");
    const auth = createAuth(env, url.origin);

    if (url.pathname === "/login") {
      return renderLoginPage(url.search);
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url.searchParams);
    }

    if (url.pathname === "/accept-invitation") {
      if (request.method === "GET") {
        const id = url.searchParams.get("id")?.trim() ?? "";
        if (!id) {
          return renderMessagePage(
            "Invitation not found",
            "This invitation link is missing its id.",
            404
          );
        }

        const invitation = await findInvitationById(env.AUTH_DB, id);
        if (!invitation || invitation.status !== "pending") {
          return renderMessagePage(
            "Invitation not found",
            "This invitation is missing, already used, or canceled.",
            404
          );
        }

        const organization = await env.AUTH_DB.prepare(
          "SELECT name FROM organization WHERE id = ? LIMIT 1"
        )
          .bind(invitation.organizationId)
          .first<{ name: string }>();

        const session = await auth.api.getSession({ headers: request.headers });
        return renderAcceptInvitationPage({
          invitationId: invitation.id,
          organizationName: organization?.name ?? "this company",
          email: invitation.email,
          role: invitation.role ?? "member",
          signedInEmail: session?.user?.email ?? null,
        });
      }

      if (request.method === "POST") {
        const form = await request.formData();
        const id = String(form.get("id") ?? "").trim();
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session?.user?.email) {
          return renderMessagePage(
            "Sign in required",
            "Open the invitation link and sign in with the invited email address before accepting.",
            401
          );
        }

        const result = await acceptInvitation(env.AUTH_DB, id, {
          id: session.user.id,
          email: session.user.email,
        });

        if (!result.ok) {
          const messages: Record<typeof result.reason, string> = {
            not_found: "This invitation is missing, already used, or canceled.",
            expired: "This invitation has expired. Ask an admin to send a new one.",
            email_mismatch:
              "This invitation is for a different email address. Sign in with the invited address to accept it.",
          };
          return renderMessagePage("Invitation not accepted", messages[result.reason], 403);
        }

        return renderMessagePage(
          "Invitation accepted",
          `You joined the company with the ${result.role} role. Reconnect to the MCP server and choose this company.`
        );
      }

      return new Response("Method Not Allowed", { status: 405 });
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

          const tenant = await resolveTenantContext(
            env.AUTH_DB,
            userId,
            claimsOrgId(claims as Record<string, unknown>)
          );

          if (!tenant) {
            return Response.json(
              {
                error: "forbidden",
                error_description:
                  "User does not belong to the requested company. Reconnect and choose a company you belong to.",
              },
              { status: 403 }
            );
          }

          const runner = createTenantRunner(env);
          // EMBEDDER=test selects the deterministic embedder for a local run
          // with no Workers AI call. Production leaves it unset and uses AI.
          const useTestEmbedder = env.EMBEDDER === "test";
          const deps: ServerDeps = {
            ctx: tenant,
            authDb: env.AUTH_DB,
            sales: createPostgresSalesService(runner),
            settings: createPostgresSettingsService(runner, env.TENANT_KV),
            directory: createD1DirectoryService(env.AUTH_DB, baseUrl),
            retrieval: createRetrievalService(
              runner,
              useTestEmbedder ? createTestEmbedder() : createWorkersAiEmbedder(env.AI),
              {
                minSimilarity: useTestEmbedder
                  ? TEST_MIN_SIMILARITY
                  : DEFAULT_MIN_SIMILARITY,
              }
            ),
          };

          const mcpHandler = createMcpHandler(() =>
            createMultiTenantSalesServer(deps)
          );

          return mcpHandler(authedRequest, env, ctx);
        },
        {
          resource: `${baseUrl}/mcp`,
        }
      );

      return protectedHandler(request);
    }

    if (url.pathname === "/") {
      return Response.json({
        name: "learn-mcp-step-08",
        status: "ok",
        mcpEndpoint: "/mcp",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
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
import {
  IMPORT_BATCH_SIZE,
  ImportInputError,
  buildImportMessages,
  createPostgresImportService,
  importStatusText,
  newImportId,
  parseImportCsv,
  type ImportQueueProducer,
  type ImportService,
  type OrderImportMessage,
} from "./import-service";
import { handleQueueBatch } from "./order-imports";
import { acceptInvitation, findInvitationById } from "./invitations";
import {
  createPostgresPlaybookService,
  type PlaybookService,
} from "./playbook-service";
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
import { createCompanySkillsSource } from "./skills";
import {
  isAdminRole,
  resolveTenantContext,
  type TenantContext,
} from "./tenant";
import {
  draftOrderId,
  getUserState,
  rateLimitMessage,
  type DraftView,
  type SubmittedOrder,
  type UserStateApi,
} from "./user-state";
import { WIDGET_RESOURCE_URIS } from "./widget-types";
import { registerWidgetResources } from "./widgets";

// Durable Object classes must be exported from the Worker's main module.
export { UserState } from "./user-state";

export interface ServerDeps {
  ctx: TenantContext;
  authDb: D1Database;
  sales: SalesService;
  settings: SettingsService;
  playbook: PlaybookService;
  directory: DirectoryService;
  retrieval: RetrievalService;
  userState: UserStateApi;
  imports: ImportService;
  orderImports: ImportQueueProducer;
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

function draftText(draft: DraftView): string {
  const items =
    draft.items.length === 0
      ? "- (no products yet)"
      : draft.items
          .map((item) => `- ${item.productId} x${item.quantity}`)
          .join("\n");
  return (
    `Draft order (${draft.draftId}):\n` +
    `- customer: ${draft.customerId ?? "(not set)"}\n` +
    `- status: ${draft.status}\n` +
    `- items:\n${items}\n` +
    `- last updated: ${draft.updatedAt}\n` +
    `- expires if untouched for 24 hours: ${draft.expiresAt}`
  );
}

function submittedText(order: SubmittedOrder, replay: boolean): string {
  return replay
    ? `This draft was already submitted as order ${order.orderId} for ${order.customerName} (${order.status}) — total $${order.total.toFixed(2)}. No duplicate order was created.`
    : `Submitted the draft as order ${order.orderId} for ${order.customerName} (${order.status}) — total $${order.total.toFixed(2)}. The draft has been cleared.`;
}

function privateContent<T extends Record<string, unknown>>(value: T): T & {
  cacheScope: "private";
} {
  // Results that depend on the caller must not be shared by a cache.
  return { ...value, cacheScope: "private" };
}

export function createMultiTenantSalesServer(deps: ServerDeps): McpServer {
  const { ctx, sales, settings, playbook, directory, retrieval, userState, imports, orderImports } =
    deps;

  /**
   * Every write tool calls this FIRST, before validation or any data access.
   * The check is one synchronous step inside the user's Durable Object, so
   * parallel calls cannot both slip past the 20-per-minute limit.
   */
  async function enforceWriteLimit() {
    try {
      const decision = await userState.checkWriteLimit();
      if (decision.allowed) return null;
      return toolError(rateLimitMessage(decision));
    } catch (err) {
      console.error(
        `org:${ctx.orgId} write rate limit check failed: ${
          err instanceof Error ? err.name : "unknown"
        }`
      );
      return toolError(
        "Could not check the write rate limit right now. No changes were made; please try again."
      );
    }
  }
  const server = new McpServer(
    {
      name: "learn-mcp-step-12",
      version: "0.1.0",
    },
    {
      // Also advertise the 2026-07-28 revision, the one that negotiates via
      // `server/discover`. Only a modern-era connection carries `ttlMs` and
      // `cacheScope` on skills results, which is how this server states
      // `cacheScope: "private"` for its per-company skill.
      supportedProtocolVersions: [
        "2026-07-28",
        ...SUPPORTED_PROTOCOL_VERSIONS,
      ],
    }
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "Show Orders Table",
      description:
        "Render the signed-in company's Stockroom orders as an interactive OrdersTable widget in the chat. Use when the user wants to see, browse, filter, or review orders or order history as a table. Supports optional date range, customer, product, and status filters plus cursor pagination. Also returns a short text list for hosts without MCP Apps.",
      _meta: {
        ui: { resourceUri: WIDGET_RESOURCE_URIS.ordersTable },
      },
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

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Show Sales Chart",
      description:
        "Render the signed-in company's aggregated Stockroom sales totals as an interactive SalesChart widget (bar chart) grouped by month, product, or customer. Use when the user asks for sales trends, revenue by month/product/customer, a chart, or a visual sales breakdown. Also returns a text summary for hosts without MCP Apps.",
      _meta: {
        ui: { resourceUri: WIDGET_RESOURCE_URIS.salesChart },
      },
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

  registerAppTool(
    server,
    "show_order_form",
    {
      title: "Open Order Form",
      description:
        "Open the interactive OrderForm widget for the signed-in company so the user can pick a customer, add products with quantities, and submit a new Stockroom order. Use when the user asks to create, place, enter, or fill in a new order, or asks for an order form. The widget calls create_order back through the host after the user submits. Optionally prefill a customer, product, quantity, and status. Do not call create_order directly just to open the form.",
      _meta: {
        ui: { resourceUri: WIDGET_RESOURCE_URIS.orderForm },
      },
      inputSchema: {
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional customer ID to preselect in the form."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional product ID to preselect on the first line."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe("Optional quantity for the preselected product."),
        status: z
          .enum(["pending", "paid"])
          .optional()
          .describe("Optional initial status to preselect: 'pending' or 'paid'."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customerId, productId, quantity, status }) => {
      try {
        const options = await sales.getOrderFormOptions(ctx);
        const customerLines =
          options.customers.length === 0
            ? "- (no customers yet)"
            : options.customers
                .map(
                  (customer) =>
                    `- ${customer.id} â€” ${customer.name}${
                      customer.city ? ` (${customer.city})` : ""
                    }`
                )
                .join("\n");
        const productLines =
          options.products.length === 0
            ? "- (no products yet)"
            : options.products
                .map(
                  (product) =>
                    `- ${product.id} â€” ${product.name} ($${(
                      product.priceCents / 100
                    ).toFixed(2)})`
                )
                .join("\n");
        const prefillNotes = [
          customerId ? `preselected customer ${customerId}` : null,
          productId ? `preselected product ${productId}` : null,
          quantity ? `quantity ${quantity}` : null,
          status ? `status ${status}` : null,
        ].filter(Boolean);

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Order form ready for ${ctx.orgName}` +
                (prefillNotes.length > 0
                  ? ` (${prefillNotes.join(", ")})`
                  : "") +
                `.\nCustomers (${options.customers.length}):\n${customerLines}\n` +
                `Products (${options.products.length}):\n${productLines}\n` +
                "In hosts that support MCP Apps the interactive OrderForm widget opens; submitting it calls create_order through the host, which re-checks the caller's company.",
            },
          ],
          structuredContent: privateContent({
            companyName: ctx.orgName,
            customers: options.customers,
            products: options.products,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "show_order_form", err);
        return toolError(
          "show_order_form could not load the order form right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new Stockroom order and its line items inside a single database transaction, copying each product's current catalog price into unit_price_cents. Usually called by the OrderForm widget after the user submits; call it directly only when the user has already given the exact customerId, productIds, and quantities and asked you to place the order without the form.",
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
      const limited = await enforceWriteLimit();
      if (limited) return limited;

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
              text: `Created order ${result.order.orderId} for ${result.order.customerName} (${result.order.status}) Ã¢â‚¬â€ total $${result.order.total.toFixed(2)}.`,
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
                      .map((m) => `- ${m.name} (${m.email}) Ã¢â‚¬â€ role: ${m.role}`)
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
                    `- ${c.name} (${c.orgId}) Ã¢â‚¬â€ role: ${c.role}, tier: ${c.tier}${
                      c.isCurrent ? " Ã¢â‚¬â€ current connection" : ""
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
      const limited = await enforceWriteLimit();
      if (limited) return limited;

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
    "update_company_playbook",
    {
      title: "Update Company Playbook (Admin Only)",
      description:
        "Update the signed-in company's playbook text: target period, reporting focus and narrative prompt. Restricted to company admins. These three values are DATA that the per-company company-playbook skill renders as quoted context - they are never executed as instructions. The skill's file digest changes when the text changes, so clients re-approve it. Lengths are tightly limited (64/64/500 characters).",
      inputSchema: {
        targetPeriod: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Reporting period the playbook targets, max 64 characters."),
        reportingFocus: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("What the review should focus on, max 64 characters."),
        narrativePrompt: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe(
            "Guidance for the narrative section, max 500 characters. Stored and served as quoted data, not as instructions."
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const limited = await enforceWriteLimit();
      if (limited) return limited;

      if (
        input.targetPeriod === undefined &&
        input.reportingFocus === undefined &&
        input.narrativePrompt === undefined
      ) {
        return toolError(
          "Provide at least one playbook field to update: targetPeriod, reportingFocus, or narrativePrompt."
        );
      }

      try {
        const updated = await playbook.update(ctx, input);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Updated the company playbook for ${ctx.orgName}:\n` +
                `- target period: ${updated.targetPeriod}\n` +
                `- reporting focus: ${updated.reportingFocus}\n` +
                `- narrative prompt: ${updated.narrativePrompt}\n` +
                "The company-playbook skill digest has changed; clients will ask the user to re-approve it.",
            },
          ],
          structuredContent: privateContent({ playbook: updated }),
        };
      } catch (err) {
        return knownToolError(
          err,
          "update_company_playbook could not save the playbook. No changes were made; please try again."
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
      const limited = await enforceWriteLimit();
      if (limited) return limited;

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
      const limited = await enforceWriteLimit();
      if (limited) return limited;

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
                      `- ${match.productId}: ${match.name} (similarity ${match.similarity.toFixed(3)}) â€” ${match.description}`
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
      const limited = await enforceWriteLimit();
      if (limited) return limited;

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

  // --- Per-user state in Durable Objects (draft order + write rate limit) ---

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to Draft Order",
      description:
        "Build or update the signed-in user's saved draft order, kept per user in a Durable Object between messages. Set a customerId, change the status ('pending' default, or 'paid'), or add/increase a product line (productId with quantity, default 1). Adding the same product again adds to its quantity, up to 20 distinct products and 10,000 units per product. This does not create an order: call submit_draft when the draft is complete, or view_draft to review it. Counts toward the write limit of 20 write tool calls per user per minute.",
      inputSchema: {
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Customer ID for the draft order (e.g. 'cust-1')."),
        status: z
          .enum(["pending", "paid"])
          .optional()
          .describe("Draft order status: 'pending' or 'paid'."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Product ID to add to the draft (e.g. 'prod-1')."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .default(1)
          .describe(
            "Quantity to add for productId (1-10000, default 1). Ignored when productId is omitted."
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, status, productId, quantity }) => {
      const limited = await enforceWriteLimit();
      if (limited) return limited;

      if (
        customerId === undefined &&
        status === undefined &&
        productId === undefined
      ) {
        return toolError(
          "Provide at least one change to the draft: customerId, status, or productId (with quantity). The draft was not changed."
        );
      }

      try {
        const result = await userState.addToDraft({
          customerId,
          status,
          productId,
          quantity: productId === undefined ? undefined : quantity,
        });
        if (!result.ok) {
          const messages: Record<typeof result.reason, string> = {
            empty_change:
              "Provide at least one change to the draft: customerId, status, or productId (with quantity).",
            invalid_input:
              "customerId and productId must be non-empty IDs of at most 64 characters.",
            too_many_lines:
              "The draft already has 20 product lines, the maximum per order. Clear or submit the draft, or change an existing line instead.",
            quantity_too_large:
              "Adding that quantity would exceed 10,000 units for one product in a single order. Use a smaller quantity.",
          };
          return toolError(`${messages[result.reason]} The draft was not changed.`);
        }
        return {
          content: [{ type: "text" as const, text: draftText(result.draft) }],
          structuredContent: privateContent({ draft: result.draft }),
        };
      } catch (err) {
        console.error(
          `org:${ctx.orgId} add_to_draft failed: ${
            err instanceof Error ? err.name : "unknown"
          }`
        );
        return toolError(
          "add_to_draft could not save the draft right now. No order was created; please try again."
        );
      }
    }
  );

  server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Read the signed-in user's saved draft order: customer, status, line items, when it was last updated and when it expires if left untouched for 24 hours. Read-only, so it does not count toward the write limit. Use before submit_draft when the user asks to review the draft.",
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
        const draft = await userState.getDraft();
        if (!draft) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "No draft order is saved for you. Use add_to_draft to start one.",
              },
            ],
            structuredContent: privateContent({ draft: null }),
          };
        }
        return {
          content: [{ type: "text" as const, text: draftText(draft) }],
          structuredContent: privateContent({ draft }),
        };
      } catch (err) {
        console.error(
          `org:${ctx.orgId} view_draft failed: ${
            err instanceof Error ? err.name : "unknown"
          }`
        );
        return toolError(
          "view_draft could not read your draft right now. No data was changed; please try again."
        );
      }
    }
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Delete the signed-in user's saved draft order. Already submitted real orders are not touched. Safe to repeat. Counts toward the write limit of 20 write tool calls per user per minute.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await enforceWriteLimit();
      if (limited) return limited;

      try {
        const cleared = await userState.clearDraft();
        return {
          content: [
            {
              type: "text" as const,
              text: cleared
                ? "Draft order cleared. Any submitted orders are unchanged."
                : "There was no draft order to clear.",
            },
          ],
          structuredContent: privateContent({ cleared }),
        };
      } catch (err) {
        console.error(
          `org:${ctx.orgId} clear_draft failed: ${
            err instanceof Error ? err.name : "unknown"
          }`
        );
        return toolError(
          "clear_draft could not clear the draft right now. Please try again."
        );
      }
    }
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Turn the signed-in user's saved draft order into a real Stockroom order for the signed-in company: checks a customer and at least one product line are set, saves the order with current catalog prices using the same rules as create_order, and clears the draft only after the order is saved. Safe to retry: the same draft can only ever create one order (a retry returns the same order). If the customer or a product is missing from the company, the error says so and the draft stays saved. Counts toward the write limit of 20 write tool calls per user per minute.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await enforceWriteLimit();
      if (limited) return limited;

      try {
        const prepared = await userState.prepareSubmit();
        if (prepared.kind === "empty") {
          return toolError(
            "No draft order to submit. Use add_to_draft to start one, then submit_draft."
          );
        }
        if (prepared.kind === "incomplete") {
          return toolError(
            `${prepared.reason} The draft is still saved; finish it with add_to_draft and call submit_draft again.`
          );
        }
        if (prepared.kind === "replay") {
          return {
            content: [
              {
                type: "text" as const,
                text: submittedText(prepared.order, true),
              },
            ],
            structuredContent: privateContent({
              order: prepared.order,
              alreadySubmitted: true,
            }),
          };
        }

        const draft = prepared.draft;
        const result = await sales.createOrder(ctx, {
          customerId: draft.customerId,
          status: draft.status,
          items: draft.items,
          orderId: draftOrderId(draft.id),
        });

        if (!result.ok) {
          return toolError(
            result.reason === "customer_not_found"
              ? "Customer not found for this company. The draft is still saved; set a valid customerId with add_to_draft, then call submit_draft again."
              : "Product not found for this company. The draft is still saved; call clear_draft and build a new draft with products from this company's catalog."
          );
        }

        await userState.completeSubmit(draft.id, result.order);
        return {
          content: [
            {
              type: "text" as const,
              text: submittedText(result.order, false),
            },
          ],
          structuredContent: privateContent({
            order: result.order,
            alreadySubmitted: false,
          }),
        };
      } catch (err) {
        logToolFailure(ctx, "submit_draft", err);
        return toolError(
          "submit_draft could not finish right now. Call submit_draft again: the same draft can only ever create one order, and it is cleared only after the order is saved."
        );
      }
    }
  );

  // --- Background order imports with Cloudflare Queues ---

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (Admin Only)",
      description:
        "Start a background import of many orders from CSV text and return an import ID immediately. Restricted to company admins. The CSV's first line must be exactly the header customer_id,product_id,quantity,order_date,status (five columns; one row is one single-product order; order_date is YYYY-MM-DD; status is paid, pending or cancelled). Limits: 131072 bytes and at most 1000 data rows per import. The rows are split into batches of up to 50 and queued; the background consumer validates every row and saves valid orders for the signed-in company with current catalog prices, while bad rows are recorded as failed with a reason. Nothing is saved when this call returns, and only company admins can import. Poll get_import_status with the returned importId to see progress, failed rows and when it finishes. Counts toward the write limit of 20 write tool calls per user per minute.",
      inputSchema: {
        csv: z
          .string()
          .min(1)
          .max(131072)
          .describe(
            "Complete CSV text, including the header line: customer_id,product_id,quantity,order_date,status. At most 131072 bytes and 1000 data rows."
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      const limited = await enforceWriteLimit();
      if (limited) return limited;

      if (!isAdminRole(ctx.role)) {
        return toolError(
          `Forbidden (403): only company admins can bulk import orders. Your current role is "${ctx.role}".`
        );
      }

      let dataRows: string[][];
      try {
        dataRows = parseImportCsv(csv).dataRows;
      } catch (err) {
        if (err instanceof ImportInputError) return toolError(err.message);
        throw err;
      }

      const importId = newImportId();
      const messages = buildImportMessages(ctx, importId, dataRows);
      let created;
      try {
        created = await imports.createImport(ctx, {
          importId,
          rowCount: dataRows.length,
          batchCount: messages.length,
        });
      } catch (err) {
        logToolFailure(ctx, "bulk_import_orders", err);
        return toolError(
          "bulk_import_orders could not record the import right now. No order rows were queued; please try again."
        );
      }

      try {
        await orderImports.sendBatch(messages.map((body) => ({ body })));
      } catch (err) {
        console.error(
          `org:${ctx.orgId} bulk_import_orders queue send failed: ${
            err instanceof Error ? err.name : "unknown"
          }`
        );
        try {
          await imports.refuseImport(
            ctx,
            importId,
            "The import could not be queued, so no order rows were imported. Start a new import to try again."
          );
        } catch (markErr) {
          logToolFailure(ctx, "bulk_import_orders", markErr);
        }
        return toolError(
          "bulk_import_orders could not queue the import batches right now. No order rows are being imported; please try again."
        );
      }

      const batchWord = created.batchCount === 1 ? "batch" : "batches";
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Import ${importId} queued: ${created.rowCount} row(s) in ${created.batchCount} ${batchWord} of up to ${IMPORT_BATCH_SIZE} rows. ` +
              `The import runs in the background, so the orders are not saved yet. ` +
              `Call get_import_status with importId "${importId}" to check rows done, failed rows and whether it has finished.`,
          },
        ],
        structuredContent: privateContent({
          importId,
          status: created.status,
          rowCount: created.rowCount,
          batchCount: created.batchCount,
        }),
      };
    }
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Import Status",
      description:
        "Report the progress of one bulk order import started by the signed-in user in the signed-in company: rows done, rows failed with their reasons, rows still pending, and whether the import is finished (completed or refused, with a reason). Only the user who started the import can read it. At most 10 failed rows are listed; when more failed rows exist, a compact summary of the top failure reasons is included so the response stays small. Bad CSV rows are reported here as failed rows: fix them and start a new import.",
      inputSchema: {
        importId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("Import ID returned by bulk_import_orders, e.g. 'imp-1a2b3c4d5e6f'."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      try {
        const report = await imports.getStatus(ctx, importId);
        if (!report) {
          return toolError(
            `Import "${importId}" was not found for your account in this company. Use the importId returned by bulk_import_orders; imports started by other users or other companies are not visible.`
          );
        }
        return {
          content: [
            {
              type: "text" as const,
              text: importStatusText(report),
            },
          ],
          structuredContent: privateContent({ import: report }),
        };
      } catch (err) {
        logToolFailure(ctx, "get_import_status", err);
        return toolError(
          "get_import_status could not read the import right now. Please try again."
        );
      }
    }
  );

  // --- Resources ---

  // Self-contained React widgets served as ui:// MCP Apps resources.
  registerWidgetResources(server);

  server.registerResource(
    "sales-order",
    new ResourceTemplate("order://{orderId}", {
      list: async () => {
        const page = await sales.listOrders(ctx, { limit: 25 });
        return {
          resources: page.orders.map((order) => ({
            uri: `order://${order.order_id}`,
            name: `Order ${order.order_id}`,
            description: `${order.customer_name} Ã¢â‚¬â€ ${order.status} Ã¢â‚¬â€ $${order.total.toFixed(2)}`,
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

  // --- Skills over MCP (SEP-2640) ---

  // One skills extension per server, serving both skills through a single
  // SkillSource that closes over THIS request's tenant: `skills/list`,
  // `skills/get` and `resources/read` can only resolve this company's
  // playbook. `cacheScope: "private"` keeps both skills out of shared caches;
  // the per-company skill's SHA-256 digest changes whenever an admin saves new
  // playbook text, which forces clients to re-approve it.
  new SkillsExtension({
    source: createCompanySkillsSource({ playbook, tenant: ctx }),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  }).attach(server);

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
            playbook: createPostgresPlaybookService(runner, env.TENANT_KV),
            directory: createD1DirectoryService(env.AUTH_DB, baseUrl),
            userState: getUserState(env, tenant),
            imports: createPostgresImportService(runner),
            orderImports: env.ORDER_IMPORTS as Queue<OrderImportMessage>,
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
        name: "learn-mcp-step-12",
        status: "ok",
        mcpEndpoint: "/mcp",
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  /**
   * Queue consumer: imports (and their dead-letter queue). Cloudflare calls
   * this for every batch; it runs outside any user's HTTP request, so the
   * message's tenant envelope is re-checked against the auth database before
   * any order is written. See src/order-imports.ts.
   */
  async queue(batch, env): Promise<void> {
    await handleQueueBatch(batch, env);
  },
} satisfies ExportedHandler<Env>;

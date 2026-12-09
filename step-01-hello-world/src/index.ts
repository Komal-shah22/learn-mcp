import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Builds a fresh stateless MCP server for a single request.
 * Keeping server creation inside this factory ensures no request state
 * leaks across concurrent callers.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Return a friendly greeting for the given name. Use when the user asks to be greeted or wants to test the Stockroom MCP connection.",
      inputSchema: {
        name: z
          .string()
          .trim()
          .min(1, "Name cannot be empty")
          .max(100, "Name must be 100 characters or fewer")
          .describe("The name of the person to greet"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's remote MCP server on Cloudflare Workers.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name, greeting },
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time, optionally formatted for a specific IANA timezone such as 'Asia/Karachi' or 'America/New_York'. Defaults to UTC.",
      inputSchema: {
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Optional IANA timezone identifier (e.g. 'UTC', 'Asia/Karachi', 'Europe/London'). Defaults to 'UTC'."
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const targetTimezone = timezone ?? "UTC";
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: targetTimezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        return {
          content: [
            {
              type: "text",
              text: `Current time in ${targetTimezone}: ${formatted}`,
            },
          ],
          structuredContent: {
            timezone: targetTimezone,
            iso: now.toISOString(),
            formatted,
          },
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${targetTimezone}". Try a valid identifier like "UTC", "Asia/Karachi", or "America/New_York".`,
            },
          ],
        };
      }
    }
  );

  return server;
}

// Create the stateless handler once at module scope; it invokes createServer() per request.
const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/") {
      return Response.json({
        name: "learn-mcp-step-01",
        status: "ok",
        mcpEndpoint: "/mcp",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

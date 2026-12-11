/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { createSalesServer } from "../src/index";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUERIES,
  DESIGN_COMPARISONS,
  QUESTION_QUERIES,
} from "../src/sales-queries";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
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

describe("learn-mcp-step-05 sales MCP server", () => {
  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("exposes describe_schema, answer_business_question, and compare_designs", async () => {
    const handler = createMcpHandler(() =>
      createSalesServer(
        { userId: "user-1", orgId: "demo-org", role: "admin" },
        "postgresql://unused:unused@localhost:5432/unused",
        env.AUTH_DB
      )
    );

    const listReq = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const listRes = await parseMcpResponse(
      await handler(listReq, env, {} as ExecutionContext)
    );
    const names = listRes.result?.tools?.map((t) => t.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
      ])
    );

    const schemaReq = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "describe_schema", arguments: {} },
      }),
    });
    const schemaRes = await parseMcpResponse(
      await handler(schemaReq, env, {} as ExecutionContext)
    );
    const tables = schemaRes.result?.structuredContent?.tables as Array<{
      name: string;
      primaryKey: string[];
    }>;
    expect(tables.map((t) => t.name)).toEqual([
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
    ]);
    for (const table of tables) {
      expect(table.primaryKey[0]).toBe("org_id");
    }
  });

  it("scopes every fixed business and comparison SQL query by $1 (org_id)", () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    for (const q of BUSINESS_QUESTIONS) {
      const spec = QUESTION_QUERIES[q];
      expect(spec.sql).toContain("org_id = $1");
    }
    for (const c of DESIGN_COMPARISONS) {
      const spec = COMPARISON_QUERIES[c];
      expect(spec.flatSql).toContain("org_id = $1");
      expect(spec.normalizedSql).toContain("org_id = $1");
    }
  });
});

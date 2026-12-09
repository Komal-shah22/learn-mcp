/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
  };
  error?: { code: number; message: string };
}

/**
 * Helper to parse Streamable HTTP responses, which may arrive as
 * application/json or text/event-stream depending on the handler.
 */
async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const body = await response.text();

  if (contentType.includes("text/event-stream")) {
    const dataLines = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);

    const lastJson = dataLines.at(-1);
    if (!lastJson) {
      throw new Error(`Empty SSE response: ${body}`);
    }
    return JSON.parse(lastJson) as JsonRpcResponse;
  }

  return JSON.parse(body) as JsonRpcResponse;
}

async function callMcp(
  id: number,
  method: string,
  params?: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });

  expect(response.status).toBe(200);
  return parseMcpResponse(response);
}

describe("learn-mcp-step-01 MCP server", () => {
  it("lists greet and get_time tools", async () => {
    const res = await callMcp(1, "tools/list");
    const toolNames = res.result?.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toContain("greet");
    expect(toolNames).toContain("get_time");
  });

  it("handles 20 concurrent greet calls without leaking state between requests", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        callMcp(index + 1, "tools/call", {
          name: "greet",
          arguments: { name },
        })
      )
    );

    responses.forEach((res, index) => {
      const expectedName = names[index];
      expect(res.error).toBeUndefined();
      expect(res.result?.isError).not.toBe(true);

      const text = res.result?.content?.[0]?.text ?? "";
      expect(text).toContain(expectedName);
      expect(res.result?.structuredContent?.name).toBe(expectedName);
    });
  });

  it("returns formatted time for a valid timezone and an error for an invalid one", async () => {
    const valid = await callMcp(100, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    expect(valid.result?.isError).not.toBe(true);
    expect(valid.result?.content?.[0]?.text).toContain("Asia/Karachi");

    const invalid = await callMcp(101, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });
    expect(invalid.result?.isError).toBe(true);
    expect(invalid.result?.content?.[0]?.text).toContain("Invalid IANA timezone");
  });
});

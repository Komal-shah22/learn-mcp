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
    resources?: Array<{ uri: string; name: string }>;
    resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
    contents?: Array<{ uri: string; text?: string }>;
    prompts?: Array<{ name: string }>;
    messages?: Array<{ role: string; content: { type: string; text: string } }>;
  };
  error?: { code: number; message: string };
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

describe("learn-mcp-step-03 resources and prompts", () => {
  it("lists note://{id} resources and reads a created note via resources/read", async () => {
    const created = await callMcp(1, "tools/call", {
      name: "create_note",
      arguments: {
        title: "Karachi Foods Q1 price list",
        account: "Karachi Foods",
        category: "pricing",
        body: "Send updated Q1 distributor price list to Ali by Friday.",
      },
    });
    const note = created.result?.structuredContent?.note as { id: string };
    const uri = `note://${note.id}`;

    const templates = await callMcp(2, "resources/templates/list");
    expect(
      templates.result?.resourceTemplates?.some(
        (t) => t.uriTemplate === "note://{id}"
      )
    ).toBe(true);

    const resources = await callMcp(3, "resources/list");
    expect(resources.result?.resources?.some((r) => r.uri === uri)).toBe(true);

    const read = await callMcp(4, "resources/read", { uri });
    expect(read.result?.contents?.[0]?.uri).toBe(uri);
    expect(read.result?.contents?.[0]?.text).toContain("Karachi Foods");
  });

  it("lists and resolves the summarize_notes prompt", async () => {
    const prompts = await callMcp(5, "prompts/list");
    expect(prompts.result?.prompts?.some((p) => p.name === "summarize_notes")).toBe(
      true
    );

    const promptResult = await callMcp(6, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    expect(promptResult.result?.messages?.[0]?.content?.text).toContain(
      'category "pricing"'
    );
  });
});

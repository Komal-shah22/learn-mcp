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

describe("learn-mcp-step-02 notes MCP server", () => {
  it("lists all four notes tools", async () => {
    const res = await callMcp(1, "tools/list");
    const toolNames = res.result?.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "list_notes",
        "get_note",
        "create_note",
        "delete_note",
      ])
    );
  });

  it("creates, lists, retrieves, and deletes a note in Workers KV", async () => {
    const created = await callMcp(2, "tools/call", {
      name: "create_note",
      arguments: {
        title: "Karachi Foods price list",
        account: "Karachi Foods",
        category: "pricing",
        body: "Called Ali at Karachi Foods, wants a price list on Friday.",
      },
    });
    expect(created.result?.isError).not.toBe(true);
    const note = created.result?.structuredContent?.note as { id: string; title: string };
    expect(note.id).toBeTruthy();
    expect(note.title).toBe("Karachi Foods price list");

    const listed = await callMcp(3, "tools/call", {
      name: "list_notes",
      arguments: { category: "pricing" },
    });
    const notes = listed.result?.structuredContent?.notes as Array<{ id: string }>;
    expect(notes.some((n) => n.id === note.id)).toBe(true);

    const fetched = await callMcp(4, "tools/call", {
      name: "get_note",
      arguments: { id: note.id },
    });
    expect(fetched.result?.isError).not.toBe(true);
    expect(fetched.result?.content?.[0]?.text).toContain("Karachi Foods");

    const deleted = await callMcp(5, "tools/call", {
      name: "delete_note",
      arguments: { id: note.id },
    });
    expect(deleted.result?.isError).not.toBe(true);
    expect(deleted.result?.structuredContent?.deleted).toBe(true);

    const missingAfterDelete = await callMcp(6, "tools/call", {
      name: "get_note",
      arguments: { id: note.id },
    });
    expect(missingAfterDelete.result?.isError).toBe(true);
    expect(missingAfterDelete.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("returns a recoverable error when deleting a non-existent note", async () => {
    const res = await callMcp(7, "tools/call", {
      name: "delete_note",
      arguments: { id: "does-not-exist" },
    });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toContain("list_notes");
  });
});

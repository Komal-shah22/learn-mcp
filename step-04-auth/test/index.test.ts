/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { createScopedServer } from "../src/index";
import migrationSql from "../migrations/0001_better_auth.sql?raw";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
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

async function callScopedTool(
  tenant: { userId: string; orgId: string; role: string },
  name: string,
  args: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const handler = createMcpHandler(() =>
    createScopedServer(tenant, env.NOTES, env.AUTH_DB)
  );
  const req = new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const res = await handler(req, env, {} as ExecutionContext);
  expect(res.status).toBe(200);
  return parseMcpResponse(res);
}

describe("learn-mcp-step-04 auth, CIMD, and tenant isolation", () => {
  beforeAll(async () => {
    const statements = migrationSql
      .split(";")
      .map((s: string) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await env.AUTH_DB.prepare(stmt).run();
    }

    const now = Date.now();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("user-a", "Alice Admin", "alice@stockroom.test", now, now),
      env.AUTH_DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("user-b", "Bob Member", "bob@stockroom.test", now, now),
      env.AUTH_DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org-1", "Karachi Foods", "karachi-foods", now),
      env.AUTH_DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem-a", "org-1", "user-a", "admin", now),
      env.AUTH_DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem-b", "org-1", "user-b", "member", now),
    ]);
  });

  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth.toLowerCase()).toContain("bearer");
    expect(wwwAuth).toContain("resource_metadata");
  });

  it("refuses 301/302/303/307/308 redirects in CIMD fetcher and allows 304 Not Modified", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const redirectFetch = async () =>
        new Response(null, {
          status,
          headers: { Location: "https://evil.example/client.json" },
        });
      await expect(
        fetchClientMetadataResource(
          "https://chatgpt.com/oauth/client.json",
          undefined,
          redirectFetch as typeof fetch
        )
      ).rejects.toThrow(`Refused HTTP ${status} redirect`);
    }

    const notModifiedFetch = async () => new Response(null, { status: 304 });
    const res = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "If-None-Match": '"abc"' } },
      notModifiedFetch as typeof fetch
    );
    expect(res.status).toBe(304);
  });

  it("isolates notes per user and enforces admin role on list_company_members", async () => {
    const adminTenant = { userId: "user-a", orgId: "org-1", role: "admin" };
    const memberTenant = { userId: "user-b", orgId: "org-1", role: "member" };

    const created = await callScopedTool(adminTenant, "create_note", {
      title: "Alice private pricing",
      account: "Karachi Foods",
      category: "pricing",
      body: "Confidential discount tier 2.",
    });
    const noteId = (created.result?.structuredContent?.note as { id: string }).id;

    // Bob (another user in the same org) cannot see or fetch Alice's note
    const bobList = await callScopedTool(memberTenant, "list_notes", {});
    expect(bobList.result?.structuredContent?.count).toBe(0);

    const bobGet = await callScopedTool(memberTenant, "get_note", { id: noteId });
    expect(bobGet.result?.isError).toBe(true);

    // Bob (member) cannot call admin-only list_company_members
    const bobMembers = await callScopedTool(
      memberTenant,
      "list_company_members",
      {}
    );
    expect(bobMembers.result?.isError).toBe(true);
    expect(bobMembers.result?.content?.[0]?.text).toContain("403");

    // Alice (admin) can call list_company_members
    const aliceMembers = await callScopedTool(
      adminTenant,
      "list_company_members",
      {}
    );
    expect(aliceMembers.result?.isError).not.toBe(true);
    const members = aliceMembers.result?.structuredContent?.members as Array<{
      userId: string;
    }>;
    expect(members.map((m) => m.userId)).toEqual(["user-a", "user-b"]);
  });
});

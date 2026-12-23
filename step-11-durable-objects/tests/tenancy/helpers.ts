/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import type { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { tenantKey, type TenantContext } from "../../src/tenant";
import {
  getUserState,
  type UserStateApi,
  type UserStateEnv,
} from "../../src/user-state";

/** The real per-user Durable Object for a test tenant context. */
export function testUserState(ctx: TenantContext): UserStateApi {
  return getUserState(env as unknown as UserStateEnv, ctx);
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: {
    tools?: Array<{
      name: string;
      title?: string;
      description?: string;
      inputSchema?: {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    content?: Array<{ type: string; text?: string }>;
    contents?: Array<{
      uri: string;
      mimeType?: string;
      text?: string;
      _meta?: Record<string, unknown>;
    }>;
    resources?: Array<{
      uri: string;
      name?: string;
      description?: string;
      mimeType?: string;
      _meta?: Record<string, unknown>;
    }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code: number; message: string; data?: unknown };
}

export function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function tenantContext(input: {
  orgId: string;
  userId: string;
  role?: string;
  tier?: "shared" | "enterprise";
  orgName?: string;
}): TenantContext {
  const tier = input.tier ?? "shared";
  return {
    orgId: input.orgId,
    userId: input.userId,
    role: input.role ?? "admin",
    tier,
    databaseBinding: tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE",
    orgName: input.orgName ?? input.orgId,
  };
}

export async function seedUser(
  userId: string,
  email: string,
  name = email
): Promise<void> {
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`
  )
    .bind(userId, name, email.toLowerCase(), now, now)
    .run();
}

export async function seedOrganization(
  orgId: string,
  name = orgId
): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`
  )
    .bind(orgId, name, orgId, new Date().toISOString())
    .run();
}

export async function seedMembership(
  orgId: string,
  userId: string,
  role = "admin"
): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function seedTenant(
  orgId: string,
  tier: "shared" | "enterprise" = "shared"
): Promise<void> {
  const binding = tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `INSERT INTO tenant (orgId, tier, databaseBinding, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(orgId, tier, binding, now, now)
    .run();
}

export async function removeMembership(
  orgId: string,
  userId: string
): Promise<void> {
  await env.AUTH_DB.prepare(
    "DELETE FROM member WHERE organizationId = ? AND userId = ?"
  )
    .bind(orgId, userId)
    .run();
}

export async function mcpCall(
  server: McpServer,
  method: string,
  params?: unknown
): Promise<JsonRpcResponse> {
  const handler = createMcpHandler(() => server);
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });

  const response = await handler(request, env as Env, {} as ExecutionContext);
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

export function toolText(response: JsonRpcResponse): string {
  return (response.result?.content ?? [])
    .map((part) => part.text ?? "")
    .join("\n");
}

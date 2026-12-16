import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { D1Dialect } from "kysely-d1";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

/**
 * Creates a Better Auth instance bound to the request's D1 database and environment.
 * Includes JWT signing, Organization (tenants & roles), MCP OAuth 2.1 server, and CIMD.
 */
export function createAuth(env: AuthEnv, fallbackOrigin?: string) {
  const baseURL = (env.BETTER_AUTH_URL || fallbackOrigin || "http://localhost:8787").replace(
    /\/$/,
    ""
  );

  return betterAuth({
    database: {
      dialect: new D1Dialect({ database: env.AUTH_DB }),
      type: "sqlite",
    },
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          // Ensure every newly registered user belongs to a personal company as an admin.
          after: async (user) => {
            const existing = await env.AUTH_DB.prepare(
              "SELECT id FROM member WHERE userId = ? LIMIT 1"
            )
              .bind(user.id)
              .first();

            if (existing) return;

            const orgId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            const now = Date.now();
            const slugBase = (user.email || user.id)
              .split("@")[0]
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "");
            const slug = `${slugBase || "personal"}-${orgId.slice(0, 6)}`;
            const orgName = user.name ? `${user.name}'s Company` : "Personal Company";
            const nowIso = new Date(now).toISOString();

            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
              ).bind(orgId, orgName, slug, now),
              env.AUTH_DB.prepare(
                "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
              ).bind(memberId, orgId, user.id, "admin", now),
              // Control-plane routing row: every new company starts shared.
              env.AUTH_DB.prepare(
                "INSERT OR IGNORE INTO tenant (orgId, tier, databaseBinding, createdAt, updatedAt) VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)"
              ).bind(orgId, nowIso, nowIso),
            ]);
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: `${baseURL}/mcp`,
        allowDynamicClientRegistration: true,
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

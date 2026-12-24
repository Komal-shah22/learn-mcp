import type { TenantContext } from "./tenant";
import { isAdminRole } from "./tenant";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";

export interface CompanySummary {
  orgId: string;
  name: string;
  role: string;
  tier: string;
  databaseBinding: string;
  isCurrent: boolean;
}

export interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
}

export interface InviteMemberInput {
  email: string;
  role: "member" | "admin";
}

export interface InvitationSummary {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  acceptUrl: string;
}

export interface DirectoryService {
  listMyCompanies(ctx: TenantContext): Promise<CompanySummary[]>;
  listMembers(ctx: TenantContext): Promise<MemberRow[]>;
  inviteMember(
    ctx: TenantContext,
    input: InviteMemberInput
  ): Promise<InvitationSummary>;
  removeMember(
    ctx: TenantContext,
    input: { email: string }
  ): Promise<{ email: string }>;
}

function requireAdmin(ctx: TenantContext, action: string): void {
  if (!isAdminRole(ctx.role)) {
    throw new ForbiddenError(
      `Forbidden (403): only company admins can ${action}. Your current role is "${ctx.role}".`
    );
  }
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Writes to Better Auth's organization tables in D1. The organization plugin's
 * HTTP endpoints expect a signed-in browser session, while an MCP tool call has
 * an OAuth token; so the tools check the caller's current admin role themselves
 * and write the same rows the plugin would write. The invitation is accepted on
 * a signed-in page, never by a tool.
 */
export function createD1DirectoryService(
  authDb: D1Database,
  baseUrl: string
): DirectoryService {
  return {
    async listMyCompanies(ctx) {
      const result = await authDb
        .prepare(
          `SELECT
             m.organizationId AS orgId,
             o.name AS name,
             m.role AS role,
             COALESCE(t.tier, 'shared') AS tier,
             COALESCE(t.databaseBinding, 'HYPERDRIVE') AS databaseBinding
           FROM member m
           JOIN organization o ON o.id = m.organizationId
           LEFT JOIN tenant t ON t.orgId = m.organizationId
           WHERE m.userId = ?
           ORDER BY o.name ASC`
        )
        .bind(ctx.userId)
        .all<Omit<CompanySummary, "isCurrent">>();

      return (result.results ?? []).map((row) => ({
        ...row,
        isCurrent: row.orgId === ctx.orgId,
      }));
    },

    async listMembers(ctx) {
      requireAdmin(ctx, "list company members");

      const result = await authDb
        .prepare(
          `SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ?
           ORDER BY m.createdAt ASC`
        )
        .bind(ctx.orgId)
        .all<MemberRow>();

      return result.results ?? [];
    },

    async inviteMember(ctx, input) {
      requireAdmin(ctx, "invite company members");

      const email = input.email.trim().toLowerCase();

      const existingMember = await authDb
        .prepare(
          `SELECT m.id
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND lower(u.email) = ?
           LIMIT 1`
        )
        .bind(ctx.orgId, email)
        .first<{ id: string }>();
      if (existingMember) {
        throw new ConflictError("That person is already a member of this company.");
      }

      const pending = await authDb
        .prepare(
          `SELECT id FROM invitation
           WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'
           LIMIT 1`
        )
        .bind(ctx.orgId, email)
        .first<{ id: string }>();
      if (pending) {
        throw new ConflictError(
          "An invitation is already pending for that email in this company."
        );
      }

      const id = crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);

      await authDb
        .prepare(
          `INSERT INTO invitation
             (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
        .bind(
          id,
          ctx.orgId,
          email,
          input.role,
          expiresAt.toISOString(),
          now.toISOString(),
          ctx.userId
        )
        .run();

      const acceptPath = `/accept-invitation?id=${encodeURIComponent(id)}`;
      return {
        id,
        email,
        role: input.role,
        status: "pending",
        expiresAt: expiresAt.toISOString(),
        acceptUrl: `${baseUrl.replace(/\/$/, "")}${acceptPath}`,
      };
    },

    async removeMember(ctx, input) {
      requireAdmin(ctx, "remove company members");

      const email = input.email.trim().toLowerCase();
      const target = await authDb
        .prepare(
          `SELECT m.id AS memberId, m.userId AS userId, m.role AS role
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND lower(u.email) = ?
           LIMIT 1`
        )
        .bind(ctx.orgId, email)
        .first<{ memberId: string; userId: string; role: string }>();

      if (!target) {
        throw new NotFoundError("Member not found for this company.");
      }
      if (target.userId === ctx.userId) {
        throw new ForbiddenError(
          "Forbidden (403): admins cannot remove their own membership."
        );
      }

      if (isAdminRole(target.role)) {
        const admins = await authDb
          .prepare(
            `SELECT COUNT(*) AS count
             FROM member
             WHERE organizationId = ? AND role IN ('admin', 'owner')`
          )
          .bind(ctx.orgId)
          .first<{ count: number }>();
        if (Number(admins?.count ?? 0) <= 1) {
          throw new ConflictError(
            "Cannot remove the last admin of a company. Promote another admin first."
          );
        }
      }

      await authDb.batch([
        authDb
          .prepare("DELETE FROM member WHERE id = ? AND organizationId = ?")
          .bind(target.memberId, ctx.orgId),
        authDb
          .prepare(
            `UPDATE invitation
             SET status = 'canceled'
             WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'`
          )
          .bind(ctx.orgId, email),
      ]);

      return { email };
    },
  };
}

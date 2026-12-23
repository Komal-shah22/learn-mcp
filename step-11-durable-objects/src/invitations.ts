import { ensureTenantRow } from "./tenant";

export interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string | number;
  inviterId: string;
}

export interface InvitationUser {
  id: string;
  email: string;
}

export type AcceptInvitationResult =
  | { ok: true; orgId: string; role: string }
  | {
      ok: false;
      reason: "not_found" | "expired" | "email_mismatch";
    };

export async function findInvitationById(
  authDb: D1Database,
  id: string
): Promise<InvitationRow | null> {
  return authDb
    .prepare(
      `SELECT id, organizationId, email, role, status, expiresAt, inviterId
       FROM invitation
       WHERE id = ?
       LIMIT 1`
    )
    .bind(id)
    .first<InvitationRow>();
}

function expiryTime(value: string | number): number {
  if (typeof value === "number") return value;
  const asNumber = Number(value);
  if (!Number.isNaN(asNumber) && value.trim() !== "") return asNumber;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Accepts a pending invitation for the signed-in user.
 *
 * No email is sent by this server, so the proof that the person owns the invited
 * address is the sign-in itself: the caller must have a session whose email
 * matches the invitation case-insensitively. This deployment does not configure
 * Better Auth email verification, so `emailVerified` is not a reliable extra
 * check; production should enable verification or SSO and require it here.
 * Documented in TENANCY.md.
 */
export async function acceptInvitation(
  authDb: D1Database,
  invitationId: string,
  user: InvitationUser
): Promise<AcceptInvitationResult> {
  const invitation = await findInvitationById(authDb, invitationId);
  if (!invitation || invitation.status !== "pending") {
    return { ok: false, reason: "not_found" };
  }
  if (expiryTime(invitation.expiresAt) <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  if (invitation.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
    return { ok: false, reason: "email_mismatch" };
  }

  const role = invitation.role ?? "member";
  const existing = await authDb
    .prepare(
      `SELECT id FROM member
       WHERE organizationId = ? AND userId = ?
       LIMIT 1`
    )
    .bind(invitation.organizationId, user.id)
    .first<{ id: string }>();

  if (!existing) {
    await authDb.batch([
      authDb
        .prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          invitation.organizationId,
          user.id,
          role,
          new Date().toISOString()
        ),
      authDb
        .prepare(
          `UPDATE invitation
           SET status = 'accepted'
           WHERE id = ? AND status = 'pending'`
        )
        .bind(invitation.id),
    ]);
  } else {
    await authDb
      .prepare(
        `UPDATE invitation
         SET status = 'accepted'
         WHERE id = ? AND status = 'pending'`
      )
      .bind(invitation.id)
      .run();
  }

  await ensureTenantRow(authDb, invitation.organizationId);

  return { ok: true, orgId: invitation.organizationId, role };
}

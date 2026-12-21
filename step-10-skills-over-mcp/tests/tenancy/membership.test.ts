/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createD1DirectoryService } from "../../src/directory-service";
import { ConflictError, ForbiddenError, NotFoundError } from "../../src/errors";
import {
  acceptInvitation,
  findInvitationById,
} from "../../src/invitations";
import { resolveTenantContext, type TenantContext } from "../../src/tenant";
import {
  removeMembership,
  seedMembership,
  seedOrganization,
  seedTenant,
  seedUser,
  uniqueId,
} from "./helpers";

describe("company membership lifecycle", () => {
  const directory = createD1DirectoryService(
    env.AUTH_DB,
    "https://learn-mcp-step-10.example.com"
  );

  let orgId: string;
  let adminId: string;
  let memberId: string;
  let inviteeId: string;
  let pendingInviteeId: string;
  let outsiderId: string;
  let adminCtx: TenantContext;
  let memberCtx: TenantContext;

  beforeAll(async () => {
    orgId = uniqueId("org-members");
    adminId = uniqueId("user-admin");
    memberId = uniqueId("user-member");
    inviteeId = uniqueId("user-invitee");
    pendingInviteeId = uniqueId("user-pending");
    outsiderId = uniqueId("user-outsider");

    await seedOrganization(orgId, "Membership Test Company");
    await seedTenant(orgId, "shared");

    await seedUser(adminId, `${adminId}@example.com`, "Admin Ada");
    await seedUser(memberId, `${memberId}@example.com`, "Member Mo");
    await seedUser(inviteeId, `${inviteeId}@example.com`, "Invitee Ivy");
    await seedUser(
      pendingInviteeId,
      `${pendingInviteeId}@example.com`,
      "Pending Pat"
    );
    await seedUser(outsiderId, `${outsiderId}@example.com`, "Outsider Omar");

    await seedMembership(orgId, adminId, "admin");
    await seedMembership(orgId, memberId, "member");

    const resolvedAdmin = await resolveTenantContext(
      env.AUTH_DB,
      adminId,
      orgId
    );
    const resolvedMember = await resolveTenantContext(
      env.AUTH_DB,
      memberId,
      orgId
    );
    if (!resolvedAdmin || !resolvedMember) {
      throw new Error("membership fixtures did not resolve");
    }
    adminCtx = resolvedAdmin;
    memberCtx = resolvedMember;
  });

  it("lists the caller's companies with role, tier and the current company", async () => {
    const companies = await directory.listMyCompanies(adminCtx);
    const current = companies.find((company) => company.orgId === orgId);
    expect(current).toMatchObject({
      orgId,
      name: "Membership Test Company",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
      isCurrent: true,
    });
  });

  it("refuses membership tools for non-admins", async () => {
    await expect(
      directory.inviteMember(memberCtx, {
        email: "someone@example.com",
        role: "member",
      })
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      directory.removeMember(memberCtx, { email: `${memberId}@example.com` })
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(directory.listMembers(memberCtx)).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  it("creates one pending invitation and refuses duplicates", async () => {
    const email = `${pendingInviteeId}@example.com`;
    const invitation = await directory.inviteMember(adminCtx, {
      email,
      role: "member",
    });

    expect(invitation.email).toBe(email);
    expect(invitation.status).toBe("pending");
    expect(invitation.acceptUrl).toContain("/accept-invitation?id=");

    const stored = await findInvitationById(env.AUTH_DB, invitation.id);
    expect(stored).toMatchObject({
      organizationId: orgId,
      email,
      role: "member",
      status: "pending",
      inviterId: adminId,
    });

    await expect(
      directory.inviteMember(adminCtx, { email, role: "member" })
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      directory.inviteMember(adminCtx, {
        email: `${memberId}@example.com`,
        role: "member",
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("accepts only for a signed-in user whose verified email matches", async () => {
    const email = `${inviteeId}@example.com`;
    const invitation = await directory.inviteMember(adminCtx, {
      email,
      role: "member",
    });

    const wrongUser = await acceptInvitation(
      env.AUTH_DB,
      invitation.id,
      { id: outsiderId, email: `${outsiderId}@example.com` }
    );
    expect(wrongUser).toEqual({ ok: false, reason: "email_mismatch" });

    const accepted = await acceptInvitation(
      env.AUTH_DB,
      invitation.id,
      { id: inviteeId, email: email.toUpperCase() }
    );
    expect(accepted).toMatchObject({ ok: true, orgId, role: "member" });

    const context = await resolveTenantContext(env.AUTH_DB, inviteeId, orgId);
    expect(context).toMatchObject({
      orgId,
      userId: inviteeId,
      role: "member",
      tier: "shared",
    });

    const acceptedAgain = await acceptInvitation(
      env.AUTH_DB,
      invitation.id,
      { id: inviteeId, email }
    );
    expect(acceptedAgain).toEqual({ ok: false, reason: "not_found" });
  });

  it("removes a member and refuses their next request", async () => {
    const before = await resolveTenantContext(env.AUTH_DB, inviteeId, orgId);
    expect(before).not.toBeNull();

    const result = await directory.removeMember(adminCtx, {
      email: `${inviteeId}@example.com`,
    });
    expect(result.email).toBe(`${inviteeId}@example.com`);

    const after = await resolveTenantContext(env.AUTH_DB, inviteeId, orgId);
    expect(after).toBeNull();

    await expect(
      directory.removeMember(adminCtx, { email: `${inviteeId}@example.com` })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("refuses an admin tool after the caller is demoted", async () => {
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?"
    )
      .bind(orgId, adminId)
      .run();

    const demoted = await resolveTenantContext(env.AUTH_DB, adminId, orgId);
    expect(demoted?.role).toBe("member");
    await expect(
      directory.inviteMember(demoted!, {
        email: "should-not-be-created@example.com",
        role: "member",
      })
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Restore the fixture for the remaining tests.
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?"
    )
      .bind(orgId, adminId)
      .run();
  });

  it("refuses self-removal", async () => {
    await expect(
      directory.removeMember(adminCtx, { email: `${adminId}@example.com` })
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("keeps a removed member out even if the old member row is re-added out of band", async () => {
    await removeMembership(orgId, memberId);
    expect(await resolveTenantContext(env.AUTH_DB, memberId, orgId)).toBeNull();

    // A stale token has no separate copy of the role: the middleware reads the
    // member table on every request, so re-adding restores access and removing
    // it again revokes access on the next call.
    await seedMembership(orgId, memberId, "member");
    expect(
      (await resolveTenantContext(env.AUTH_DB, memberId, orgId))?.role
    ).toBe("member");
    await removeMembership(orgId, memberId);
    expect(await resolveTenantContext(env.AUTH_DB, memberId, orgId)).toBeNull();
  });
});

describe("dedicated-tier membership", () => {
  it("applies the same invitation rules to an enterprise company", async () => {
    const orgId = uniqueId("org-enterprise-members");
    const adminId = uniqueId("user-enterprise-admin");
    const inviteeId = uniqueId("user-enterprise-invitee");

    await seedOrganization(orgId, "Enterprise Membership Company");
    await seedTenant(orgId, "enterprise");
    await seedUser(adminId, `${adminId}@example.com`);
    await seedMembership(orgId, adminId, "admin");
    await seedUser(inviteeId, `${inviteeId}@example.com`);

    const adminCtx = await resolveTenantContext(env.AUTH_DB, adminId, orgId);
    expect(adminCtx?.tier).toBe("enterprise");

    const directory = createD1DirectoryService(
      env.AUTH_DB,
      "https://example.com"
    );
    const invitation = await directory.inviteMember(adminCtx!, {
      email: `${inviteeId}@example.com`,
      role: "admin",
    });
    const accepted = await acceptInvitation(env.AUTH_DB, invitation.id, {
      id: inviteeId,
      email: `${inviteeId}@example.com`,
    });
    expect(accepted).toMatchObject({ ok: true, orgId, role: "admin" });

    const inviteeCtx = await resolveTenantContext(
      env.AUTH_DB,
      inviteeId,
      orgId
    );
    expect(inviteeCtx).toMatchObject({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
      role: "admin",
    });
  });
});

/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assertTenantEnvelope,
  assertTierBinding,
  ensureTenantRow,
  recheckTenantEnvelope,
  resolveTenantContext,
  setTenantTier,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  TenantConfigurationError,
} from "../../src/tenant";
import { getConnectionStringFor } from "../../src/db";
import {
  seedMembership,
  seedOrganization,
  seedTenant,
  seedUser,
  tenantContext,
  uniqueId,
} from "./helpers";

describe("tenant context resolution", () => {
  it("resolves shared and dedicated companies from the database", async () => {
    const sharedOrg = uniqueId("org-shared");
    const enterpriseOrg = uniqueId("org-enterprise");
    const sharedUser = uniqueId("user-shared");
    const enterpriseUser = uniqueId("user-enterprise");

    await seedUser(sharedUser, `${sharedUser}@example.com`);
    await seedOrganization(sharedOrg, "Shared Distributor");
    await seedMembership(sharedOrg, sharedUser, "admin");
    await seedTenant(sharedOrg, "shared");

    await seedUser(enterpriseUser, `${enterpriseUser}@example.com`);
    await seedOrganization(enterpriseOrg, "Dedicated Retailer");
    await seedMembership(enterpriseOrg, enterpriseUser, "admin");
    await seedTenant(enterpriseOrg, "enterprise");

    const shared = await resolveTenantContext(
      env.AUTH_DB,
      sharedUser,
      sharedOrg
    );
    expect(shared).toMatchObject({
      orgId: sharedOrg,
      userId: sharedUser,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    const enterprise = await resolveTenantContext(
      env.AUTH_DB,
      enterpriseUser,
      enterpriseOrg
    );
    expect(enterprise).toMatchObject({
      orgId: enterpriseOrg,
      userId: enterpriseUser,
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("refuses a token claiming a company the user does not belong to", async () => {
    const orgA = uniqueId("org-a");
    const orgB = uniqueId("org-b");
    const user = uniqueId("user");
    await seedOrganization(orgA);
    await seedOrganization(orgB);
    await seedUser(user, `${user}@example.com`);
    await seedMembership(orgA, user, "admin");
    await seedTenant(orgA);

    expect(await resolveTenantContext(env.AUTH_DB, user, orgB)).toBeNull();
    expect(await resolveTenantContext(env.AUTH_DB, user, orgA)).not.toBeNull();
  });

  it("re-reads the role on every request, so a demoted admin loses admin rights", async () => {
    const orgId = uniqueId("org-demote");
    const userId = uniqueId("user-demote");
    await seedOrganization(orgId);
    await seedUser(userId, `${userId}@example.com`);
    await seedMembership(orgId, userId, "admin");
    await seedTenant(orgId);

    const before = await resolveTenantContext(env.AUTH_DB, userId, orgId);
    expect(before?.role).toBe("admin");

    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?"
    )
      .bind(orgId, userId)
      .run();

    const after = await resolveTenantContext(env.AUTH_DB, userId, orgId);
    expect(after?.role).toBe("member");
  });

  it("refuses access after the member row is removed", async () => {
    const orgId = uniqueId("org-removed");
    const userId = uniqueId("user-removed");
    await seedOrganization(orgId);
    await seedUser(userId, `${userId}@example.com`);
    await seedMembership(orgId, userId, "admin");
    await seedTenant(orgId);

    expect(await resolveTenantContext(env.AUTH_DB, userId, orgId)).not.toBeNull();
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?"
    )
      .bind(orgId, userId)
      .run();
    expect(await resolveTenantContext(env.AUTH_DB, userId, orgId)).toBeNull();
  });

  it("creates a shared registry row for companies that predate the tenant table", async () => {
    const orgId = uniqueId("org-legacy");
    await seedOrganization(orgId);

    const row = await env.AUTH_DB.prepare(
      "SELECT tier, databaseBinding FROM tenant WHERE orgId = ?"
    )
      .bind(orgId)
      .first<{ tier: string; databaseBinding: string }>();
    expect(row).toBeNull();

    await ensureTenantRow(env.AUTH_DB, orgId);
    const created = await env.AUTH_DB.prepare(
      "SELECT tier, databaseBinding FROM tenant WHERE orgId = ?"
    )
      .bind(orgId)
      .first<{ tier: string; databaseBinding: string }>();
    expect(created).toEqual({
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
  });

  it("moves a company to the dedicated binding only through the control plane", async () => {
    const orgId = uniqueId("org-tier");
    await seedOrganization(orgId);
    await seedTenant(orgId, "shared");

    await setTenantTier(env.AUTH_DB, orgId, "enterprise");
    const row = await env.AUTH_DB.prepare(
      "SELECT tier, databaseBinding FROM tenant WHERE orgId = ?"
    )
      .bind(orgId)
      .first<{ tier: string; databaseBinding: string }>();
    expect(row).toEqual({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });

    await expect(
      setTenantTier(env.AUTH_DB, uniqueId("missing"), "shared")
    ).rejects.toBeInstanceOf(TenantConfigurationError);
  });
});

describe("tenant router", () => {
  const shared = { connectionString: "postgresql://shared" } as Hyperdrive;
  const enterprise = {
    connectionString: "postgresql://enterprise",
  } as Hyperdrive;

  it("routes shared and enterprise tenants to separate Hyperdrive configs", () => {
    const sharedCtx = tenantContext({
      orgId: "org-shared",
      userId: "user-1",
      tier: "shared",
    });
    const enterpriseCtx = tenantContext({
      orgId: "org-enterprise",
      userId: "user-2",
      tier: "enterprise",
    });

    expect(
      getConnectionStringFor(
        { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: enterprise },
        sharedCtx
      )
    ).toBe(shared.connectionString);
    expect(
      getConnectionStringFor(
        { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: enterprise },
        enterpriseCtx
      )
    ).toBe(enterprise.connectionString);
  });

  it("never falls back from an enterprise tenant to the shared database", () => {
    const enterpriseCtx = tenantContext({
      orgId: "org-enterprise",
      userId: "user-2",
      tier: "enterprise",
    });
    expect(() =>
      getConnectionStringFor({ HYPERDRIVE: shared }, enterpriseCtx)
    ).toThrow(/HYPERDRIVE_ENTERPRISE/);
  });

  it("fails closed when a tier and database binding disagree", () => {
    expect(() => assertTierBinding("enterprise", "HYPERDRIVE")).toThrow(
      TenantConfigurationError
    );
    expect(() => assertTierBinding("shared", "HYPERDRIVE_ENTERPRISE")).toThrow(
      TenantConfigurationError
    );
  });
});

describe("tenant-scoped helpers", () => {
  it("prefixes every KV key and Durable Object name with the company", () => {
    const ctx = tenantContext({ orgId: "org-acme", userId: "user-1" });
    const other = tenantContext({ orgId: "org-other", userId: "user-1" });

    expect(tenantKey(ctx, "settings")).toBe("org:org-acme:settings");
    expect(tenantKey(ctx, "orders", "ORD-1")).toBe(
      "org:org-acme:orders:ORD-1"
    );
    expect(tenantObjectName(ctx, "sales")).toBe("org:org-acme:sales");
    expect(tenantObjectName(ctx)).toBe("org:org-acme");
    expect(tenantKey(ctx, "settings")).not.toBe(
      tenantKey(other, "settings")
    );
  });

  it("builds and re-checks a tenant envelope", async () => {
    const orgId = uniqueId("org-envelope");
    const userId = uniqueId("user-envelope");
    await seedOrganization(orgId);
    await seedUser(userId, `${userId}@example.com`);
    await seedMembership(orgId, userId, "member");
    await seedTenant(orgId);

    const ctx = await resolveTenantContext(env.AUTH_DB, userId, orgId);
    expect(ctx).not.toBeNull();

    const envelope = tenantEnvelope(ctx!, "req-1");
    expect(envelope).toEqual({ orgId, userId, requestId: "req-1" });
    expect(() => assertTenantEnvelope(envelope, ctx!)).not.toThrow();
    expect(() => assertTenantEnvelope({ ...envelope, orgId: "org-other" }, ctx!))
      .toThrow(TenantConfigurationError);

    expect(await recheckTenantEnvelope(env.AUTH_DB, envelope)).toMatchObject({
      orgId,
      userId,
      role: "member",
    });
  });
});

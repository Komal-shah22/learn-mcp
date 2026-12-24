/**
 * One tenant context per request.
 *
 * The company always comes from the verified token (or, when a token carries no
 * company claim, from the user's first membership). It never comes from tool
 * input. Membership and role are read from D1 on every request, so a removed
 * member or a demoted admin loses access on the next call.
 */

export const SHARED_TIER = "shared" as const;
export const ENTERPRISE_TIER = "enterprise" as const;
export type TenantTier = typeof SHARED_TIER | typeof ENTERPRISE_TIER;

export const SHARED_DB_BINDING = "HYPERDRIVE" as const;
export const ENTERPRISE_DB_BINDING = "HYPERDRIVE_ENTERPRISE" as const;
export type TenantDatabaseBinding =
  | typeof SHARED_DB_BINDING
  | typeof ENTERPRISE_DB_BINDING;

export interface TenantContext {
  /** Company id from the verified token's membership, never from tool input. */
  orgId: string;
  /** Signed-in user id from the verified token. */
  userId: string;
  /** Current role read from the membership table on this request. */
  role: string;
  /** Isolation tier from the control-plane tenant registry. */
  tier: TenantTier;
  /** Hyperdrive binding the router may use for this tenant. */
  databaseBinding: TenantDatabaseBinding;
  /** Display name for list_my_companies. */
  orgName: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantConfigurationError";
  }
}

export function isAdminRole(role: string): boolean {
  return role === "admin" || role === "owner";
}

function normalizeTier(value: unknown): TenantTier {
  if (value === SHARED_TIER || value === ENTERPRISE_TIER) return value;
  throw new TenantConfigurationError(
    `Unknown tenant tier "${String(value)}". Expected "shared" or "enterprise".`
  );
}

function normalizeBinding(value: unknown): TenantDatabaseBinding {
  if (value === SHARED_DB_BINDING || value === ENTERPRISE_DB_BINDING) {
    return value;
  }
  throw new TenantConfigurationError(
    `Unknown tenant database binding "${String(value)}".`
  );
}

/**
 * Fails closed on a mismatched tier/binding. A shared tenant must never be sent
 * to the enterprise database, and an enterprise tenant must never fall back to
 * the shared tables where other companies' rows live.
 */
export function assertTierBinding(
  tier: TenantTier,
  binding: TenantDatabaseBinding
): void {
  if (tier === ENTERPRISE_TIER && binding !== ENTERPRISE_DB_BINDING) {
    throw new TenantConfigurationError(
      `Enterprise tenant must use ${ENTERPRISE_DB_BINDING}, not ${binding}.`
    );
  }
  if (tier === SHARED_TIER && binding !== SHARED_DB_BINDING) {
    throw new TenantConfigurationError(
      `Shared tenant must use ${SHARED_DB_BINDING}, not ${binding}.`
    );
  }
}

/** Creates a missing registry row as shared. Existing rows are never changed. */
export async function ensureTenantRow(
  authDb: D1Database,
  orgId: string
): Promise<void> {
  const now = new Date().toISOString();
  await authDb
    .prepare(
      `INSERT OR IGNORE INTO tenant
         (orgId, tier, databaseBinding, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(orgId, SHARED_TIER, SHARED_DB_BINDING, now, now)
    .run();
}

export interface TenantRouting {
  orgId: string;
  orgName: string;
  tier: TenantTier;
  databaseBinding: TenantDatabaseBinding;
}

/**
 * Resolves only where a company's data lives, without checking membership.
 * Background queue consumers need this to read an import and to record an
 * authority refusal even after the originating user was removed from the
 * company. It is never used to authorize work: every order write still runs
 * after `recheckTenantEnvelope` confirms the user is a current admin.
 */
export async function resolveTenantRouting(
  authDb: D1Database,
  orgId: string
): Promise<TenantRouting | null> {
  if (!orgId) return null;
  const row = await authDb
    .prepare(
      `SELECT
         o.id AS orgId,
         o.name AS orgName,
         t.tier AS tier,
         t.databaseBinding AS databaseBinding
       FROM organization o
       LEFT JOIN tenant t ON t.orgId = o.id
       WHERE o.id = ?
       LIMIT 1`
    )
    .bind(orgId)
    .first<{
      orgId: string;
      orgName: string;
      tier: string | null;
      databaseBinding: string | null;
    }>();
  if (!row) return null;

  let tier: TenantTier;
  let databaseBinding: TenantDatabaseBinding;
  if (row.tier === null || row.databaseBinding === null) {
    await ensureTenantRow(authDb, row.orgId);
    tier = SHARED_TIER;
    databaseBinding = SHARED_DB_BINDING;
  } else {
    tier = normalizeTier(row.tier);
    databaseBinding = normalizeBinding(row.databaseBinding);
  }
  assertTierBinding(tier, databaseBinding);
  return {
    orgId: row.orgId,
    orgName: row.orgName,
    tier,
    databaseBinding,
  };
}

interface TenantRow {
  organizationId: string;
  role: string;
  orgName: string;
  tier: string | null;
  databaseBinding: string | null;
}

/**
 * Resolves the request's tenant once. `tokenOrgId` is the company claim from the
 * verified token, when present. Returns null when the user is not a member of
 * that company (removed, forged claim, or a claim for a company the user never
 * joined).
 */
export async function resolveTenantContext(
  authDb: D1Database,
  userId: string,
  tokenOrgId?: string
): Promise<TenantContext | null> {
  if (!userId) return null;

  const baseSql = `
    SELECT
      m.organizationId,
      m.role,
      o.name AS orgName,
      t.tier AS tier,
      t.databaseBinding AS databaseBinding
    FROM member m
    JOIN organization o ON o.id = m.organizationId
    LEFT JOIN tenant t ON t.orgId = m.organizationId
    WHERE m.userId = ?`;

  const row = tokenOrgId
    ? await authDb
        .prepare(`${baseSql} AND m.organizationId = ? LIMIT 1`)
        .bind(userId, tokenOrgId)
        .first<TenantRow>()
    : await authDb
        .prepare(`${baseSql} ORDER BY m.createdAt ASC LIMIT 1`)
        .bind(userId)
        .first<TenantRow>();

  if (!row) return null;

  let tier: TenantTier;
  let databaseBinding: TenantDatabaseBinding;

  if (row.tier === null || row.databaseBinding === null) {
    // Existing organizations created before migration 0002 get a shared row.
    await ensureTenantRow(authDb, row.organizationId);
    tier = SHARED_TIER;
    databaseBinding = SHARED_DB_BINDING;
  } else {
    tier = normalizeTier(row.tier);
    databaseBinding = normalizeBinding(row.databaseBinding);
  }

  assertTierBinding(tier, databaseBinding);

  return {
    orgId: row.organizationId,
    userId,
    role: row.role,
    tier,
    databaseBinding,
    orgName: row.orgName,
  };
}

/**
 * Admin-only control-plane change (run by an operator script, never by a tool).
 * Moving a company to the enterprise tier requires its dedicated database and
 * Hyperdrive config to exist first.
 */
export async function setTenantTier(
  authDb: D1Database,
  orgId: string,
  tier: TenantTier
): Promise<void> {
  const binding =
    tier === ENTERPRISE_TIER ? ENTERPRISE_DB_BINDING : SHARED_DB_BINDING;
  const result = await authDb
    .prepare(
      `UPDATE tenant
       SET tier = ?, databaseBinding = ?, updatedAt = ?
       WHERE orgId = ?`
    )
    .bind(tier, binding, new Date().toISOString(), orgId)
    .run();
  if ((result.meta.changes ?? 0) === 0) {
    throw new TenantConfigurationError(`No tenant registry row for ${orgId}.`);
  }
}

/** KV keys always start with the company: org:<orgId>:<parts...>. */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/** Durable Object names always start with the company: org:<orgId>[:parts]. */
export function tenantObjectName(ctx: TenantContext, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/** Envelope carried by queue messages, Workflow params, tasks and events. */
export function tenantEnvelope(
  ctx: TenantContext,
  requestId: string
): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/** A handler refusing an envelope that does not match its resolved tenant. */
export function assertTenantEnvelope(
  envelope: TenantEnvelope,
  ctx: TenantContext
): void {
  if (envelope.orgId !== ctx.orgId || envelope.userId !== ctx.userId) {
    throw new TenantConfigurationError(
      "Tenant envelope does not match the resolved tenant context."
    );
  }
}

/**
 * Re-checks an envelope's user against the database before consequential work.
 * Returns null when membership or the company changed, so the handler can stop.
 */
export async function recheckTenantEnvelope(
  authDb: D1Database,
  envelope: TenantEnvelope
): Promise<TenantContext | null> {
  return resolveTenantContext(authDb, envelope.userId, envelope.orgId);
}

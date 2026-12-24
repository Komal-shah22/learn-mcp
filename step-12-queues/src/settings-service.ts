import type { TenantRunner } from "./db";
import { ForbiddenError } from "./errors";
import { SETTINGS_SELECT_SQL, SETTINGS_UPSERT_SQL } from "./sales-queries";
import { isAdminRole, tenantKey, type TenantContext } from "./tenant";

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThresholdCents: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface UpdateSettingsInput {
  currency?: string;
  fiscalYearStartMonth?: number;
  salesThresholdCents?: number;
}

export interface SettingsService {
  get(ctx: TenantContext): Promise<CompanySettings>;
  update(
    ctx: TenantContext,
    input: UpdateSettingsInput
  ): Promise<CompanySettings>;
}

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThresholdCents: 0,
  updatedAt: null,
  updatedBy: null,
};

/** Cached settings live 60 seconds; update deletes the key immediately. */
const SETTINGS_CACHE_TTL_SECONDS = 60;

interface SettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold_cents: number | string;
  updated_at: string;
  updated_by: string;
}

function fromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThresholdCents: Number(row.sales_threshold_cents),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function createPostgresSettingsService(
  runner: TenantRunner,
  kv: KVNamespace
): SettingsService {
  async function read(ctx: TenantContext): Promise<CompanySettings> {
    const key = tenantKey(ctx, "settings");
    const cached = await kv.get<CompanySettings>(key, "json");
    if (cached) return cached;

    const row = await runner(ctx, (db) =>
      db
        .query<SettingsRow>(SETTINGS_SELECT_SQL, [ctx.orgId])
        .then((r) => r.rows[0] ?? null)
    );

    const settings = row ? fromRow(row) : DEFAULT_COMPANY_SETTINGS;
    await kv.put(key, JSON.stringify(settings), {
      expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
    });
    return settings;
  }

  return {
    get: read,

    async update(ctx, input) {
      if (!isAdminRole(ctx.role)) {
        throw new ForbiddenError(
          `Forbidden (403): only company admins can update company settings. Your current role is "${ctx.role}".`
        );
      }

      const current = await read(ctx);
      const next: CompanySettings = {
        currency: (input.currency ?? current.currency).toUpperCase(),
        fiscalYearStartMonth:
          input.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
        salesThresholdCents:
          input.salesThresholdCents ?? current.salesThresholdCents,
        updatedAt: null,
        updatedBy: ctx.userId,
      };

      await runner(ctx, (db) =>
        db.query(SETTINGS_UPSERT_SQL, [
          ctx.orgId,
          next.currency,
          next.fiscalYearStartMonth,
          next.salesThresholdCents,
          ctx.userId,
        ])
      );

      // Clear the per-company cache key so the next read sees the new values.
      await kv.delete(tenantKey(ctx, "settings"));

      return {
        ...next,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}

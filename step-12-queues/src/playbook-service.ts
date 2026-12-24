import type { TenantRunner } from "./db";
import { ForbiddenError } from "./errors";
import { PLAYBOOK_SELECT_SQL, PLAYBOOK_UPSERT_SQL } from "./sales-queries";
import { isAdminRole, tenantKey, type TenantContext } from "./tenant";

/**
 * The company playbook: three short pieces of admin-authored text that the
 * per-company `company-playbook` skill renders into its body.
 *
 * The service's job is storage and the admin gate. It deliberately does NOT
 * treat the text as instructions anywhere: values are stored verbatim (after
 * control-character cleanup) and the skill layer renders them inside a fixed
 * template as quoted data. See src/skill-prompt.ts.
 */

export interface CompanyPlaybook {
  targetPeriod: string;
  reportingFocus: string;
  narrativePrompt: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface UpdatePlaybookInput {
  targetPeriod?: string;
  reportingFocus?: string;
  narrativePrompt?: string;
}

export interface PlaybookService {
  get(ctx: TenantContext): Promise<CompanyPlaybook>;
  update(
    ctx: TenantContext,
    input: UpdatePlaybookInput
  ): Promise<CompanyPlaybook>;
}

/** What a company gets before anyone edits its playbook (also the SQL defaults). */
export const DEFAULT_COMPANY_PLAYBOOK: CompanyPlaybook = {
  targetPeriod: "this month",
  reportingFocus: "total revenue and at-risk orders",
  narrativePrompt:
    "Explain what changed, name the biggest driver, and flag anything at risk.",
  updatedAt: null,
  updatedBy: null,
};

/** Cached playbooks live 60 seconds; update deletes the key immediately. */
const PLAYBOOK_CACHE_TTL_SECONDS = 60;

interface PlaybookRow {
  target_period: string;
  reporting_focus: string;
  narrative_prompt: string;
  updated_at: string;
  updated_by: string;
}

/**
 * Drop C0 control characters (keeping tab/newline/carriage return) so stored
 * text can never smuggle terminal escapes or split the skill's frontmatter.
 * This is output hygiene, not an attempt to read the text as instructions.
 */
export function cleanPlaybookText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function fromRow(row: PlaybookRow): CompanyPlaybook {
  return {
    targetPeriod: cleanPlaybookText(row.target_period),
    reportingFocus: cleanPlaybookText(row.reporting_focus),
    narrativePrompt: cleanPlaybookText(row.narrative_prompt),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function createPostgresPlaybookService(
  runner: TenantRunner,
  kv: KVNamespace
): PlaybookService {
  async function read(ctx: TenantContext): Promise<CompanyPlaybook> {
    const key = tenantKey(ctx, "playbook");
    const cached = await kv.get<CompanyPlaybook>(key, "json");
    if (cached) return cached;

    const row = await runner(ctx, (db) =>
      db
        .query<PlaybookRow>(PLAYBOOK_SELECT_SQL, [ctx.orgId])
        .then((r) => r.rows[0] ?? null)
    );

    const playbook = row ? fromRow(row) : DEFAULT_COMPANY_PLAYBOOK;
    await kv.put(key, JSON.stringify(playbook), {
      expirationTtl: PLAYBOOK_CACHE_TTL_SECONDS,
    });
    return playbook;
  }

  return {
    get: read,

    async update(ctx, input) {
      if (!isAdminRole(ctx.role)) {
        throw new ForbiddenError(
          `Forbidden (403): only company admins can update the company playbook. Your current role is "${ctx.role}".`
        );
      }

      const current = await read(ctx);
      const next: CompanyPlaybook = {
        targetPeriod: cleanPlaybookText(
          input.targetPeriod ?? current.targetPeriod
        ),
        reportingFocus: cleanPlaybookText(
          input.reportingFocus ?? current.reportingFocus
        ),
        narrativePrompt: cleanPlaybookText(
          input.narrativePrompt ?? current.narrativePrompt
        ),
        updatedAt: null,
        updatedBy: ctx.userId,
      };

      await runner(ctx, (db) =>
        db.query(PLAYBOOK_UPSERT_SQL, [
          ctx.orgId,
          next.targetPeriod,
          next.reportingFocus,
          next.narrativePrompt,
          ctx.userId,
        ])
      );

      // Clear the per-company cache key so the next read sees the new values.
      await kv.delete(tenantKey(ctx, "playbook"));

      return {
        ...next,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}

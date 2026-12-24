/**
 * Shared helpers for the query-scoping check (book lesson 19.12).
 *
 * Row-level security hides another company's rows even when a business query
 * forgets `org_id`, so the data matrix alone cannot catch that mistake. This
 * check is the second lock: every business query must name `org_id` itself.
 */

export const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "company_settings",
  "company_playbook",
  "policy_documents",
  "policy_passages",
  "imports",
  "import_rows",
] as const;

const BUSINESS_TABLE_PATTERN =
  "(customers|categories|products|orders|order_items|company_settings|company_playbook|policy_documents|policy_passages|imports|import_rows)";

/** True when the SQL touches a business table at all. */
export function looksLikeBusinessQuery(sql: string): boolean {
  const tableRef = new RegExp(
    `\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:public\\.)?${BUSINESS_TABLE_PATTERN}\\b`,
    "i"
  );
  const deleteFrom = new RegExp(
    `\\bDELETE\\s+FROM\\s+(?:public\\.)?${BUSINESS_TABLE_PATTERN}\\b`,
    "i"
  );
  return tableRef.test(sql) || deleteFrom.test(sql);
}

/** True when the query scopes itself by `org_id` instead of trusting RLS. */
export function isScopedByOrgId(sql: string): boolean {
  // SELECT/UPDATE/DELETE queries must filter on the first bound parameter.
  if (/\borg_id\s*=\s*\$1\b/.test(sql)) return true;

  // Inserts scope the row by putting org_id in the column list, bound to $1.
  if (/^INSERT\s+INTO\b/i.test(sql.trim()) && /\borg_id\b/.test(sql)) {
    return /\$1\b/.test(sql);
  }

  return false;
}

/** Returns a short, single-line preview for an error message. */
export function preview(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * Finds an inline business-table query in a source file. All business SQL must
 * live in src/sales-queries.ts, src/retrieval-queries.ts or
 * src/imports-queries.ts where the static check can see it.
 */
export function findInlineBusinessSql(source: string): string | null {
  const match = source.match(
    new RegExp(
      `\\b(?:FROM|JOIN|INTO|UPDATE|DELETE\\s+FROM)\\s+(?:public\\.)?${BUSINESS_TABLE_PATTERN}\\b`,
      "i"
    )
  );
  return match ? match[0] : null;
}

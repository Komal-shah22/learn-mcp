/**
 * Every SQL statement for bulk order imports (step 12).
 *
 * They live in this *_queries.ts module so `npm run db:check-queries` can prove
 * that each business statement scopes itself by `org_id = $1` (inserts carry
 * `org_id` in the column list) instead of trusting RLS alone. RLS is still
 * forced on both tables, so the database refuses any row for another company.
 */

export const IMPORT_INSERT_SQL = `
  INSERT INTO imports (
    org_id,
    import_id,
    created_by,
    row_count,
    batch_count
  )
  VALUES ($1, $2, $3, $4, $5)
  RETURNING
    import_id,
    created_by,
    row_count,
    batch_count,
    status,
    reason,
    created_at::text AS created_at,
    finished_at::text AS finished_at
`;

export const IMPORT_INSERT_ROWS_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_no)
  SELECT $1, $2, row_no
  FROM unnest($3::int[]) AS row_no
`;

export const IMPORT_SELECT_SQL = `
  SELECT
    import_id,
    created_by,
    row_count,
    batch_count,
    status,
    reason,
    created_at::text AS created_at,
    finished_at::text AS finished_at
  FROM imports
  WHERE org_id = $1 AND import_id = $2
`;

// Used by get_import_status: only the user who started the import can read it,
// and only inside their own company.
export const IMPORT_SELECT_FOR_USER_SQL = `
  SELECT
    import_id,
    created_by,
    row_count,
    batch_count,
    status,
    reason,
    created_at::text AS created_at,
    finished_at::text AS finished_at
  FROM imports
  WHERE org_id = $1 AND import_id = $2 AND created_by = $3
`;

export const IMPORT_ROWS_SELECT_SQL = `
  SELECT row_no, status, order_id, reason
  FROM import_rows
  WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])
  ORDER BY row_no ASC
`;

export const IMPORT_COUNTS_SQL = `
  SELECT
    COUNT(*)::int AS total,
    COUNT(*) FILTER (WHERE status = 'done')::int AS done,
    COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
    COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
  FROM import_rows
  WHERE org_id = $1 AND import_id = $2
`;

export const IMPORT_FAILED_ROWS_SQL = `
  SELECT row_no, reason
  FROM import_rows
  WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
  ORDER BY row_no ASC
  LIMIT $3
`;

export const IMPORT_FAILED_SUMMARY_SQL = `
  SELECT COALESCE(reason, 'Unknown error') AS reason, COUNT(*)::int AS count
  FROM import_rows
  WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
  GROUP BY reason
  ORDER BY count DESC, reason ASC
  LIMIT $3
`;

export const IMPORT_ROW_MARK_DONE_SQL = `
  UPDATE import_rows
  SET status = 'done', order_id = $4, reason = NULL, processed_at = NOW()
  WHERE org_id = $1 AND import_id = $2 AND row_no = $3 AND status = 'pending'
  RETURNING row_no
`;

export const IMPORT_ROW_MARK_FAILED_SQL = `
  UPDATE import_rows
  SET status = 'failed', order_id = NULL, reason = $4, processed_at = NOW()
  WHERE org_id = $1 AND import_id = $2 AND row_no = $3 AND status = 'pending'
  RETURNING row_no
`;

export const IMPORT_ROWS_MARK_FAILED_SQL = `
  UPDATE import_rows
  SET status = 'failed', order_id = NULL, reason = $4, processed_at = NOW()
  WHERE org_id = $1 AND import_id = $2
    AND row_no = ANY($3::int[])
    AND status = 'pending'
  RETURNING row_no
`;

export const IMPORT_REFUSE_SQL = `
  UPDATE imports
  SET status = 'refused', reason = $3, finished_at = NOW()
  WHERE org_id = $1 AND import_id = $2 AND status = 'processing'
  RETURNING import_id
`;

export const IMPORT_REFUSE_ROWS_SQL = `
  UPDATE import_rows
  SET status = 'failed', order_id = NULL, reason = $3, processed_at = NOW()
  WHERE org_id = $1 AND import_id = $2 AND status = 'pending'
`;

export const IMPORT_FINALIZE_SQL = `
  UPDATE imports
  SET status = 'completed', finished_at = NOW()
  WHERE org_id = $1 AND import_id = $2 AND status = 'processing'
    AND NOT EXISTS (
      SELECT 1
      FROM import_rows r
      WHERE r.org_id = imports.org_id
        AND r.import_id = imports.import_id
        AND r.status = 'pending'
    )
  RETURNING import_id
`;

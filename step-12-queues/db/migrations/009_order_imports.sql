-- Migration 009: bulk order imports and their per-row status, protected by RLS.
--
-- `imports` is the parent record returned by bulk_import_orders; `import_rows`
-- holds one row per CSV data row so the background consumer can report rows
-- done, rows failed and why, and so a retried queue message can see that a row
-- was already processed. Both tables are tenant-scoped exactly like every
-- other business table: org_id is part of the primary key, RLS is enabled and
-- forced, and stockroom_connector gets DML but never TRUNCATE.

CREATE TABLE IF NOT EXISTS public.imports (
  org_id text NOT NULL,
  import_id text NOT NULL,
  created_by text NOT NULL,
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 1000),
  batch_count integer NOT NULL CHECK (batch_count BETWEEN 1 AND 20),
  status text NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'refused')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK (
    status <> 'refused'
    OR (reason IS NOT NULL AND char_length(reason) BETWEEN 1 AND 500)
  )
);

CREATE TABLE IF NOT EXISTS public.import_rows (
  org_id text NOT NULL,
  import_id text NOT NULL,
  row_no integer NOT NULL CHECK (row_no > 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'done', 'failed')),
  order_id text,
  reason text,
  processed_at timestamptz,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE,
  CHECK (
    status <> 'failed'
    OR (reason IS NOT NULL AND char_length(reason) BETWEEN 1 AND 500)
  ),
  CHECK (status <> 'done' OR order_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS imports_org_creator_idx
  ON public.imports (org_id, created_by, created_at DESC);

CREATE INDEX IF NOT EXISTS import_rows_org_import_status_idx
  ON public.import_rows (org_id, import_id, status);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.imports,
  public.import_rows
TO stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.imports,
  public.import_rows
FROM stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.imports,
  public.import_rows
FROM CURRENT_USER;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_rows;
CREATE POLICY tenant_isolation ON public.import_rows
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Fail loudly if either table loses its tenant policy or gains TRUNCATE.
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['imports', 'import_rows']
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = table_name
        AND policyname = 'tenant_isolation'
        AND qual LIKE '%app.tenant_id%'
        AND with_check LIKE '%app.tenant_id%'
    ) THEN
      RAISE EXCEPTION
        '% must keep its tenant_isolation policy with USING and WITH CHECK', table_name;
    END IF;

    IF has_table_privilege('stockroom_connector', format('public.%I', table_name), 'TRUNCATE') THEN
      RAISE EXCEPTION 'stockroom_connector must not have TRUNCATE on %', table_name;
    END IF;

    IF has_table_privilege(current_user, format('public.%I', table_name), 'TRUNCATE') THEN
      RAISE EXCEPTION
        'The migration owner (%) must not have TRUNCATE on %', current_user, table_name;
    END IF;
  END LOOP;
END
$$;

-- Migration 006: per-company settings, stored in Neon and protected by RLS.
--
-- The settings table is a business table like every other: it carries org_id,
-- has forced row-level security, and the connector gets DML but never TRUNCATE.
-- The Worker caches a company's settings in Workers KV under
-- org:<orgId>:settings, and clears that key on update.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold_cents bigint NOT NULL DEFAULT 0
    CHECK (sales_threshold_cents >= 0),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  updated_by text NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings
  TO stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_settings FROM stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_settings FROM CURRENT_USER;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Fail loudly if the policy is ever weakened or the connector gains TRUNCATE.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'company_settings'
      AND policyname = 'tenant_isolation'
      AND qual LIKE '%app.tenant_id%'
      AND with_check LIKE '%app.tenant_id%'
  ) THEN
    RAISE EXCEPTION 'company_settings must keep its tenant_isolation policy with USING and WITH CHECK';
  END IF;

  IF has_table_privilege('stockroom_connector', 'public.company_settings', 'TRUNCATE') THEN
    RAISE EXCEPTION 'stockroom_connector must not have TRUNCATE on company_settings';
  END IF;

  IF has_table_privilege(current_user, 'public.company_settings', 'TRUNCATE') THEN
    RAISE EXCEPTION 'The migration owner must not have TRUNCATE on company_settings';
  END IF;
END
$$;

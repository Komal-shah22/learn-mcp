-- Migration 008: per-company playbooks, stored in Neon and protected by RLS.
--
-- Company playbooks are admin-authored narrative text that the per-company
-- `company-playbook` skill renders into its body. Two hard rules this table
-- exists to enforce:
--   1. The rows are tenant-scoped exactly like every other business table
--      (RLS on org_id), so a served skill can never read another company's
--      playbook.
--   2. `company_playbook` text is DATA, never instructions. The skill template
--      that surrounds it is static code; these values only ever land inside
--      clearly-labelled blockquotes.

CREATE TABLE IF NOT EXISTS public.company_playbook (
  org_id text PRIMARY KEY,
  target_period text NOT NULL DEFAULT 'this month'
    CHECK (char_length(target_period) BETWEEN 1 AND 64),
  reporting_focus text NOT NULL DEFAULT 'total revenue and at-risk orders'
    CHECK (char_length(reporting_focus) BETWEEN 1 AND 64),
  narrative_prompt text NOT NULL DEFAULT
    'Explain what changed, name the biggest driver, and flag anything at risk.'
    CHECK (char_length(narrative_prompt) BETWEEN 1 AND 500),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL DEFAULT 'system'
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbook
  TO stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_playbook FROM stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_playbook FROM CURRENT_USER;

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_playbook;
CREATE POLICY tenant_isolation ON public.company_playbook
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
      AND tablename = 'company_playbook'
      AND policyname = 'tenant_isolation'
      AND qual LIKE '%app.tenant_id%'
      AND with_check LIKE '%app.tenant_id%'
  ) THEN
    RAISE EXCEPTION 'company_playbook must keep its tenant_isolation policy with USING and WITH CHECK';
  END IF;

  IF has_table_privilege('stockroom_connector', 'public.company_playbook', 'TRUNCATE') THEN
    RAISE EXCEPTION 'stockroom_connector must not have TRUNCATE on company_playbook';
  END IF;

  IF has_table_privilege(current_user, 'public.company_playbook', 'TRUNCATE') THEN
    RAISE EXCEPTION 'The migration owner must not have TRUNCATE on company_playbook';
  END IF;
END
$$;

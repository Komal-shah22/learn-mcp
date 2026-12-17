-- Migration 005: least-privilege connector role + forced Row-Level Security.
--
-- Create this role with SQL, never in the Neon Console/API: roles created there
-- join neon_superuser, which includes BYPASSRLS and would skip every policy.
--
-- After running this migration, set the role's password by hand on this branch
-- (Neon roles and passwords are branch-scoped; never commit the password):
--   ALTER ROLE stockroom_connector WITH PASSWORD '<strong-password>';
--
-- Neon note: the project owner (for example neondb_owner) also inherits
-- neon_superuser/BYPASSRLS. The Worker therefore never uses the owner role; it
-- uses stockroom_connector. FORCE ROW LEVEL SECURITY is still enabled so any
-- future non-BYPASSRLS owner cannot silently skip the policies.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      WITH LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE stockroom_connector
      WITH LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- The Worker may use the public schema but may never create objects in it.
DO $$
BEGIN
  BEGIN
    EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipped REVOKE CREATE ON SCHEMA public FROM PUBLIC (not schema owner).';
  END;
END
$$;

REVOKE ALL ON SCHEMA public FROM stockroom_connector;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
REVOKE CREATE ON SCHEMA public FROM stockroom_connector;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM stockroom_connector;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM stockroom_connector;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM stockroom_connector;

-- DML only on business tables. No DDL, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_connector;

-- TRUNCATE is not covered by row-level security, so it must not be granted.
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
FROM stockroom_connector;

-- Neither role may TRUNCATE. The owner keeps ownership (ALTER/DROP), but the
-- grantable TRUNCATE privilege is removed from the owner too. This migration
-- must therefore run as the table owner (DATABASE_URL), never as the connector.
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
FROM CURRENT_USER;

-- The unnormalized demo spreadsheet is not part of the app.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'staging') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA staging FROM stockroom_connector';
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM stockroom_connector';
    EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA staging FROM stockroom_connector';
    EXECUTE 'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA staging FROM stockroom_connector';
  END IF;
END
$$;

-- SECURITY DEFINER functions run with their owner's rights and can skip policies.
-- There are none in this schema, and the connector must not be able to run one.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM stockroom_connector;
DO $$
BEGIN
  BEGIN
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipped default function privileges (not schema owner).';
  END;
END
$$;

-- Enable and FORCE row-level security on every business table. The policy is for
-- ALL roles (not just the connector) so nobody in the app path is exempt.
-- current_setting('app.tenant_id', true) returns NULL when unset, so the
-- comparison fails closed: no tenant means no rows and no writes.
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Secondary indexes for the production list/summary paths. They all lead with
-- org_id, so a tenant's page never scans another tenant's rows first.
CREATE INDEX IF NOT EXISTS orders_tenant_date_idx
  ON public.orders (org_id, order_date DESC, order_id DESC);
CREATE INDEX IF NOT EXISTS orders_tenant_customer_idx
  ON public.orders (org_id, customer_id, order_date DESC);
CREATE INDEX IF NOT EXISTS orders_tenant_status_idx
  ON public.orders (org_id, status);
CREATE INDEX IF NOT EXISTS order_items_tenant_product_idx
  ON public.order_items (org_id, product_id);
CREATE INDEX IF NOT EXISTS products_tenant_category_idx
  ON public.products (org_id, category_id);

-- Keep the pooled connector from holding a transaction open forever.
ALTER ROLE stockroom_connector SET statement_timeout = '15s';
ALTER ROLE stockroom_connector SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE stockroom_connector SET search_path = public;
ALTER ROLE stockroom_connector SET row_security = on;

-- The connector may connect, but PUBLIC normally already has CONNECT. Do not
-- fail the migration if this role cannot grant it explicitly.
DO $$
BEGIN
  BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_connector', current_database());
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipped explicit GRANT CONNECT; PUBLIC CONNECT is normally enough.';
  END;
END
$$;

-- Fail the migration if the connector can bypass RLS.
DO $$
DECLARE
  bypass boolean;
  is_super boolean;
BEGIN
  SELECT rolbypassrls, rolsuper INTO bypass, is_super
  FROM pg_roles
  WHERE rolname = 'stockroom_connector';

  IF bypass OR is_super THEN
    RAISE EXCEPTION 'stockroom_connector must not have BYPASSRLS or SUPERUSER';
  END IF;
END
$$;

-- Fail if the connector has TRUNCATE anywhere it should not.
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'customers', 'categories', 'products', 'orders', 'order_items'
  ]
  LOOP
    IF has_table_privilege('stockroom_connector', format('public.%I', table_name), 'TRUNCATE') THEN
      RAISE EXCEPTION 'stockroom_connector must not have TRUNCATE on %', table_name;
    END IF;
    IF has_table_privilege(current_user, format('public.%I', table_name), 'TRUNCATE') THEN
      RAISE EXCEPTION
        'The migration owner (%) still has TRUNCATE on %. Run this migration as the table owner.',
        current_user, table_name;
    END IF;
  END LOOP;

  IF has_schema_privilege('stockroom_connector', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'stockroom_connector must not have CREATE on schema public';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'staging')
     AND has_schema_privilege('stockroom_connector', 'staging', 'USAGE') THEN
    RAISE EXCEPTION 'stockroom_connector must not have USAGE on schema staging';
  END IF;
END
$$;

-- Fail if a SECURITY DEFINER function in public is executable by the connector.
DO $$
DECLARE
  fn record;
BEGIN
  FOR fn IN
    SELECT p.oid, p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    IF has_function_privilege('stockroom_connector', fn.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'SECURITY DEFINER function % is executable by stockroom_connector', fn.proname;
    END IF;
  END LOOP;
END
$$;

-- Fail if the connector can read a view that does not run with the caller's rights.
DO $$
DECLARE
  view_row record;
BEGIN
  FOR view_row IN
    SELECT c.relname, c.relkind, c.reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
  LOOP
    IF has_table_privilege('stockroom_connector', format('public.%I', view_row.relname), 'SELECT') THEN
      IF view_row.relkind = 'm'
         OR NOT COALESCE(view_row.reloptions, ARRAY[]::text[]) @> ARRAY['security_invoker=true'] THEN
        RAISE EXCEPTION
          'View % is readable by stockroom_connector but is not a security_invoker view',
          view_row.relname;
      END IF;
    END IF;
  END LOOP;
END
$$;

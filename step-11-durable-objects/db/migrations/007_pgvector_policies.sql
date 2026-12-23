-- Migration 007: search by meaning with pgvector, inside the same company rules.
--
-- Passages and their embeddings are business rows like every other row: they
-- carry org_id, have forced row-level security, and the connector gets DML but
-- never TRUNCATE. A search never runs outside the tenant transaction, so one
-- company's passages can never appear in another company's results.
--
-- This migration also gives products a plain description and a description
-- embedding column, so `find_products` can search the catalog by meaning.

CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- Product descriptions (one plain sentence per sample product).
-- ---------------------------------------------------------------------------

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

UPDATE public.products SET description = CASE product_id
  WHEN 'prod-1' THEN 'Aromatic long-grain basmati rice in a five-kilogram sack, a staple for restaurants and family kitchens.'
  WHEN 'prod-2' THEN 'A five-litre tin of refined cooking oil for frying and everyday kitchen use.'
  WHEN 'prod-3' THEN 'A ten-kilogram bag of fine wheat flour for bakeries making bread, naan and pastries.'
  WHEN 'prod-4' THEN 'Refined white sugar in a five-kilogram bag for sweetening drinks and baking.'
  WHEN 'prod-5' THEN 'Loose-leaf green tea in a one-kilogram pack for a light, refreshing hot drink.'
  WHEN 'prod-6' THEN 'A twenty-four litre insulated cold storage box that keeps vaccines, dairy and frozen goods cold during delivery.'
  ELSE description
END
WHERE product_id IN ('prod-1', 'prod-2', 'prod-3', 'prod-4', 'prod-5', 'prod-6');

-- The cold-storage product is new in this step. Add it to the demo seed and to
-- every company that already copied the demo catalog.
INSERT INTO public.categories (org_id, category_id, name)
VALUES ('demo-org', 'cat-5', 'Cold Storage')
ON CONFLICT DO NOTHING;

INSERT INTO public.products
  (org_id, product_id, category_id, name, catalog_price_cents, description)
VALUES (
  'demo-org',
  'prod-6',
  'cat-5',
  'Insulated Cold Box 24L',
  8900,
  'A twenty-four litre insulated cold storage box that keeps vaccines, dairy and frozen goods cold during delivery.'
)
ON CONFLICT DO NOTHING;

INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT org_id, 'cat-5', 'Cold Storage'
FROM public.products
WHERE org_id <> 'demo-org'
ON CONFLICT DO NOTHING;

INSERT INTO public.products
  (org_id, product_id, category_id, name, catalog_price_cents, description)
SELECT DISTINCT
  org_id,
  'prod-6',
  'cat-5',
  'Insulated Cold Box 24L',
  8900,
  'A twenty-four litre insulated cold storage box that keeps vaccines, dairy and frozen goods cold during delivery.'
FROM public.products
WHERE org_id <> 'demo-org'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Policy documents and passages.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  updated_by text NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  content text NOT NULL CHECK (length(content) > 0),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line_no),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents,
  public.policy_passages
TO stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.policy_documents,
  public.policy_passages
FROM stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.policy_documents,
  public.policy_passages
FROM CURRENT_USER;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Cosine distance is the operator the tools use (<=>), so the index must use
-- the cosine operator class. At a few hundred rows Postgres will scan instead;
-- the index starts to matter at thousands of passages. See NOTES.md.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_idx
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

-- Fail loudly if the column type drifts from the model's 1,024 dimensions.
DO $$
DECLARE
  passage_type text;
  product_type text;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO passage_type
  FROM pg_attribute
  WHERE attrelid = 'public.policy_passages'::regclass
    AND attname = 'embedding';

  IF passage_type <> 'vector(1024)' THEN
    RAISE EXCEPTION
      'policy_passages.embedding must be vector(1024), found %', passage_type;
  END IF;

  SELECT format_type(atttypid, atttypmod) INTO product_type
  FROM pg_attribute
  WHERE attrelid = 'public.products'::regclass
    AND attname = 'description_embedding';

  IF product_type <> 'vector(1024)' THEN
    RAISE EXCEPTION
      'products.description_embedding must be vector(1024), found %', product_type;
  END IF;
END
$$;

-- Fail loudly if a policy loses its tenant predicate or gains TRUNCATE.
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['policy_documents', 'policy_passages']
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

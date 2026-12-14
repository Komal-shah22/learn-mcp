-- Migration 002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value; no comma-separated repeating groups.
-- Splits multi-product cells from staging.flat_sales into one row per product.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INT NOT NULL CHECK (quantity > 0),
  unit_price_cents INT NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

INSERT INTO staging.sales_1nf (
  org_id, order_id, line_no, order_date, status,
  customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price_cents
)
SELECT
  f.org_id,
  f.order_id,
  ROW_NUMBER() OVER (PARTITION BY f.org_id, f.order_id ORDER BY f.row_id, p.ord) AS line_no,
  f.order_date,
  f.status,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  TRIM(p.prod) AS product_name,
  TRIM(SPLIT_PART(f.category_name, ',', p.ord::INT)) AS category_name,
  f.quantity,
  CASE
    WHEN POSITION(',' IN f.product_name) > 0 THEN ROUND(f.unit_price_cents / 2.0)::INT
    ELSE f.unit_price_cents
  END AS unit_price_cents
FROM staging.flat_sales f
CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(f.product_name, ',')) WITH ORDINALITY AS p(prod, ord)
ON CONFLICT DO NOTHING;

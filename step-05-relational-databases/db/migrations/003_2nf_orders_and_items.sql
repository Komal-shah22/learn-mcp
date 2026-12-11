-- Migration 003: Second Normal Form (2NF)
-- Rule: Every non-key column must depend on the WHOLE primary key, not part of it.
-- Moves order-level facts (order_date, status, customer_*) out of order lines.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INT NOT NULL CHECK (quantity > 0),
  unit_price_cents INT NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf(org_id, order_id)
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, status, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, status, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_no
ON CONFLICT DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id, order_id, line_no, product_name, category_name, quantity, unit_price_cents
)
SELECT
  org_id, order_id, line_no, product_name, category_name, quantity, unit_price_cents
FROM staging.sales_1nf
ON CONFLICT DO NOTHING;

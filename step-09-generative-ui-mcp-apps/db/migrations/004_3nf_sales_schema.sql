-- Migration 004: Third Normal Form (3NF) with tenant-scoped composite keys
-- Rule: No non-key column depends on another non-key column.
-- Every table includes org_id in its primary key and foreign keys so no row
-- can ever reference another company's row.
-- Deliberate copy on purpose: order_items.unit_price_cents preserves the sale price
-- even when products.catalog_price_cents changes later.

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price_cents INT NOT NULL CHECK (catalog_price_cents >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paid', 'pending', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INT NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INT NOT NULL CHECK (quantity > 0),
  unit_price_cents INT NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, product_id)
);

-- Seed normalized demo-org data (single source of truth per customer, category, product)
INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
  ('demo-org', 'cust-1', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi'),
  ('demo-org', 'cust-2', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore'),
  ('demo-org', 'cust-3', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad'),
  ('demo-org', 'cust-4', 'Multan Wholesale', 'bilal@multanws.pk', 'Multan'),
  ('demo-org', 'cust-5', 'Faisalabad Traders', 'zara@fsdtraders.pk', 'Faisalabad')
ON CONFLICT DO NOTHING;

INSERT INTO categories (org_id, category_id, name) VALUES
  ('demo-org', 'cat-1', 'Grains'),
  ('demo-org', 'cat-2', 'Oils'),
  ('demo-org', 'cat-3', 'Sweeteners'),
  ('demo-org', 'cat-4', 'Beverages')
ON CONFLICT DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, name, catalog_price_cents) VALUES
  ('demo-org', 'prod-1', 'cat-1', 'Basmati Rice 5kg', 2400),
  ('demo-org', 'prod-2', 'cat-2', 'Cooking Oil 5L', 2950),
  ('demo-org', 'prod-3', 'cat-1', 'Wheat Flour 10kg', 1450),
  ('demo-org', 'prod-4', 'cat-3', 'Sugar 5kg', 1100),
  ('demo-org', 'prod-5', 'cat-4', 'Green Tea 1kg', 1950)
ON CONFLICT DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES
  ('demo-org', 'ORD-1001', 'cust-1', '2026-01-12', 'paid'),
  ('demo-org', 'ORD-1002', 'cust-2', '2026-02-05', 'paid'),
  ('demo-org', 'ORD-1003', 'cust-3', '2026-03-18', 'paid'),
  ('demo-org', 'ORD-1004', 'cust-1', '2026-04-22', 'paid'),
  ('demo-org', 'ORD-1005', 'cust-4', '2026-05-09', 'paid'),
  ('demo-org', 'ORD-1006', 'cust-2', '2026-06-14', 'paid'),
  ('demo-org', 'ORD-1007', 'cust-1', '2026-07-03', 'paid'),
  ('demo-org', 'ORD-1008', 'cust-5', '2026-08-19', 'pending'),
  ('demo-org', 'ORD-1009', 'cust-4', '2026-09-11', 'paid'),
  ('demo-org', 'ORD-1010', 'cust-1', '2026-10-04', 'paid'),
  ('demo-org', 'ORD-1011', 'cust-3', '2026-11-16', 'paid'),
  ('demo-org', 'ORD-1012', 'cust-5', '2026-11-28', 'cancelled'),
  ('demo-org', 'ORD-1013', 'cust-2', '2026-12-03', 'paid')
ON CONFLICT DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES
  ('demo-org', 'ORD-1001', 1, 'prod-1', 20, 2200),
  ('demo-org', 'ORD-1001', 2, 'prod-2', 15, 2800),
  ('demo-org', 'ORD-1002', 1, 'prod-3', 30, 1450),
  ('demo-org', 'ORD-1003', 1, 'prod-1', 10, 2200),
  ('demo-org', 'ORD-1003', 2, 'prod-2', 10, 2800),
  ('demo-org', 'ORD-1004', 1, 'prod-4', 25, 1100),
  ('demo-org', 'ORD-1005', 1, 'prod-5', 18, 1900),
  ('demo-org', 'ORD-1006', 1, 'prod-1', 40, 2400),
  ('demo-org', 'ORD-1007', 1, 'prod-2', 30, 2800),
  ('demo-org', 'ORD-1008', 1, 'prod-3', 50, 1450),
  ('demo-org', 'ORD-1009', 1, 'prod-4', 12, 1100),
  ('demo-org', 'ORD-1009', 2, 'prod-5', 12, 1900),
  ('demo-org', 'ORD-1010', 1, 'prod-1', 35, 2400),
  ('demo-org', 'ORD-1011', 1, 'prod-2', 22, 2950),
  ('demo-org', 'ORD-1012', 1, 'prod-4', 10, 1100),
  ('demo-org', 'ORD-1013', 1, 'prod-5', 24, 1950)
ON CONFLICT DO NOTHING;

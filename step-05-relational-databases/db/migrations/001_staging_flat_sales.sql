-- Migration 001: Unnormalized flat sales spreadsheet in staging schema
-- Deliberately includes 1NF violations (multi-product cells) and update anomalies
-- (conflicting customer city and product price) to contrast with the 3NF design.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INT NOT NULL,
  unit_price_cents INT NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, status,
  customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price_cents
) VALUES
  ('demo-org', 'ORD-1001', '2026-01-12', 'paid', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Grains', 20, 2200),
  ('demo-org', 'ORD-1001', '2026-01-12', 'paid', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Cooking Oil 5L', 'Oils', 15, 2800),
  ('demo-org', 'ORD-1002', '2026-02-05', 'paid', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Wheat Flour 10kg', 'Grains', 30, 1450),
  -- Multi-product cell (breaks 1NF)
  ('demo-org', 'ORD-1003', '2026-03-18', 'paid', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad', 'Basmati Rice 5kg, Cooking Oil 5L', 'Grains, Oils', 10, 5000),
  ('demo-org', 'ORD-1004', '2026-04-22', 'paid', 'Karachi Foods', 'ali@karachifoods.pk', 'Lahore', 'Sugar 5kg', 'Sweeteners', 25, 1100),
  ('demo-org', 'ORD-1005', '2026-05-09', 'paid', 'Multan Wholesale', 'bilal@multanws.pk', 'Multan', 'Green Tea 1kg', 'Beverages', 18, 1900),
  ('demo-org', 'ORD-1006', '2026-06-14', 'paid', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Basmati Rice 5kg', 'Grains', 40, 2400),
  ('demo-org', 'ORD-1007', '2026-07-03', 'paid', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Cooking Oil 5L', 'Oils', 30, 2800),
  ('demo-org', 'ORD-1008', '2026-08-19', 'pending', 'Faisalabad Traders', 'zara@fsdtraders.pk', 'Faisalabad', 'Wheat Flour 10kg', 'Grains', 50, 1450),
  -- Multi-product cell (breaks 1NF)
  ('demo-org', 'ORD-1009', '2026-09-11', 'paid', 'Multan Wholesale', 'bilal@multanws.pk', 'Multan', 'Sugar 5kg, Green Tea 1kg', 'Sweeteners, Beverages', 12, 3000),
  ('demo-org', 'ORD-1010', '2026-10-04', 'paid', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Grains', 35, 2400),
  ('demo-org', 'ORD-1011', '2026-11-16', 'paid', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad', 'Cooking Oil 5L', 'Oils', 22, 2950),
  ('demo-org', 'ORD-1012', '2026-11-28', 'cancelled', 'Faisalabad Traders', 'zara@fsdtraders.pk', 'Faisalabad', 'Sugar 5kg', 'Sweeteners', 10, 1100),
  ('demo-org', 'ORD-1013', '2026-12-03', 'paid', 'Lahore Mart', 'sana@lahoremart.pk', 'Lahore', 'Green Tea 1kg', 'Beverages', 24, 1950);

export const ORDER_STATUSES = ["paid", "pending", "cancelled"] as const;
export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;

export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

export const SUMMARY_QUERIES: Record<
  SummaryGroupBy,
  { description: string; sql: string }
> = {
  month: {
    description: "Total non-cancelled revenue and order count by month.",
    sql: `
      SELECT
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS label,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM orders o
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY DATE_TRUNC('month', o.order_date)
      ORDER BY label ASC
      LIMIT $2
    `,
  },
  product: {
    description: "Total units sold and revenue grouped by product.",
    sql: `
      SELECT
        p.product_id AS id,
        p.name AS label,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM order_items oi
      JOIN orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.product_id, p.name
      ORDER BY revenue DESC
      LIMIT $2
    `,
  },
  customer: {
    description: "Total orders and spend grouped by customer.",
    sql: `
      SELECT
        cu.customer_id AS id,
        cu.name AS label,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM customers cu
      JOIN orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC
      LIMIT $2
    `,
  },
};

/**
 * Cursor pagination uses a stable (order_date, order_id) tuple, newest first.
 * Cursors are opaque to the model: "YYYY-MM-DD|ORDER_ID".
 */
export const LIST_ORDERS_SQL = `
  SELECT
    o.order_id,
    o.order_date::text AS order_date,
    o.status,
    cu.customer_id,
    cu.name AS customer_name,
    ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::float AS total
  FROM orders o
  JOIN customers cu
    ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR o.customer_id = $4::text)
    AND (
      $5::text IS NULL
      OR EXISTS (
        SELECT 1
        FROM order_items oi_filter
        WHERE oi_filter.org_id = o.org_id
          AND oi_filter.order_id = o.order_id
          AND oi_filter.product_id = $5::text
      )
    )
    AND ($6::text IS NULL OR o.status = $6::text)
    AND (
      $7::date IS NULL
      OR (o.order_date, o.order_id) < ($7::date, $8::text)
    )
  GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $9
`;

export function encodeCursor(orderDate: string, orderId: string): string {
  return `${orderDate}|${orderId}`;
}

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

/**
 * Returns null when the cursor is absent or malformed. Callers should return a
 * recoverable error instead of passing a malformed cursor to Postgres.
 */
export function parseCursor(
  cursor?: string
): { date: string; id: string } | null {
  if (!cursor) return null;
  const separator = cursor.indexOf("|");
  if (separator === -1) return null;

  const date = cursor.slice(0, separator);
  const id = cursor.slice(separator + 1);
  if (!isValidIsoDate(date) || id.length === 0 || id.length > 128) {
    return null;
  }

  return { date, id };
}

// The write tool uses these statements inside one forTenant() transaction, so
// the order header and every line either all commit or all roll back.
export const CREATE_ORDER_SELECT_CUSTOMER_SQL = `
  SELECT customer_id, name
  FROM customers
  WHERE org_id = $1 AND customer_id = $2
`;

export const CREATE_ORDER_SELECT_PRODUCTS_SQL = `
  SELECT product_id, name, catalog_price_cents
  FROM products
  WHERE org_id = $1 AND product_id = ANY($2::text[])
`;

export const CREATE_ORDER_INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
  VALUES ($1, $2, $3, $4, $5)
`;

export const CREATE_ORDER_INSERT_ITEM_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents)
  VALUES ($1, $2, $3, $4, $5, $6)
`;

// Admin-only seed statements. They live here too so the static scoping check
// sees every business query, including the manual `npm run db:seed` path.
export const SEED_COUNT_CUSTOMERS_SQL = `
  SELECT COUNT(*)::text AS count
  FROM customers
  WHERE org_id = $1
`;

export const SEED_SELECT_CUSTOMERS_SQL = `
  SELECT customer_id, name, email, city
  FROM customers
  WHERE org_id = $1
`;

export const SEED_SELECT_CATEGORIES_SQL = `
  SELECT category_id, name
  FROM categories
  WHERE org_id = $1
`;

export const SEED_SELECT_PRODUCTS_SQL = `
  SELECT product_id, category_id, name, catalog_price_cents
  FROM products
  WHERE org_id = $1
`;

export const SEED_SELECT_ORDERS_SQL = `
  SELECT order_id, customer_id, order_date, status
  FROM orders
  WHERE org_id = $1
`;

export const SEED_SELECT_ORDER_ITEMS_SQL = `
  SELECT order_id, line_no, product_id, quantity, unit_price_cents
  FROM order_items
  WHERE org_id = $1
`;

export const SEED_INSERT_CUSTOMER_SQL = `
  INSERT INTO customers (org_id, customer_id, name, email, city)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT DO NOTHING
`;

export const SEED_INSERT_CATEGORY_SQL = `
  INSERT INTO categories (org_id, category_id, name)
  VALUES ($1, $2, $3)
  ON CONFLICT DO NOTHING
`;

export const SEED_INSERT_PRODUCT_SQL = `
  INSERT INTO products (org_id, product_id, category_id, name, catalog_price_cents)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT DO NOTHING
`;

export const SEED_INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT DO NOTHING
`;

export const SEED_INSERT_ORDER_ITEM_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents)
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT DO NOTHING
`;

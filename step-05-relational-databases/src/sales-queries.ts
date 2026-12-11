export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products_by_revenue",
  "top_products_by_units",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "recent_orders",
  "order_status_breakdown",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "monthly_revenue",
  "product_prices",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

export const NORMALIZED_SCHEMA_DESCRIPTION = {
  designNotes: [
    "Every business table carries org_id in its primary key and foreign keys so no row can point to another company's row.",
    "1NF: One atomic value per cell (multi-product cells split into order_items rows).",
    "2NF: Order facts (order_date, status, customer_id) live in orders; line facts live in order_items.",
    "3NF: Customer, category, and product facts live once in customers, categories, and products.",
    "Deliberate copy on purpose: order_items.unit_price_cents records the sale price at checkout so catalog price updates never rewrite history.",
  ],
  tables: [
    {
      name: "customers",
      primaryKey: ["org_id", "customer_id"],
      unique: [["org_id", "email"]],
      columns: ["org_id", "customer_id", "name", "email", "city", "created_at"],
    },
    {
      name: "categories",
      primaryKey: ["org_id", "category_id"],
      unique: [["org_id", "name"]],
      columns: ["org_id", "category_id", "name"],
    },
    {
      name: "products",
      primaryKey: ["org_id", "product_id"],
      unique: [["org_id", "name"]],
      foreignKeys: ["(org_id, category_id) -> categories(org_id, category_id)"],
      checks: ["catalog_price_cents >= 0"],
      columns: ["org_id", "product_id", "category_id", "name", "catalog_price_cents"],
    },
    {
      name: "orders",
      primaryKey: ["org_id", "order_id"],
      foreignKeys: ["(org_id, customer_id) -> customers(org_id, customer_id)"],
      checks: ["status IN ('paid', 'pending', 'cancelled')"],
      columns: ["org_id", "order_id", "customer_id", "order_date", "status"],
    },
    {
      name: "order_items",
      primaryKey: ["org_id", "order_id", "line_no"],
      foreignKeys: [
        "(org_id, order_id) -> orders(org_id, order_id)",
        "(org_id, product_id) -> products(org_id, product_id)",
      ],
      checks: ["line_no > 0", "quantity > 0", "unit_price_cents >= 0"],
      columns: [
        "org_id",
        "order_id",
        "line_no",
        "product_id",
        "quantity",
        "unit_price_cents",
      ],
    },
  ],
};

interface QuestionSpec {
  description: string;
  sql: string;
  usesLimit: boolean;
}

export const QUESTION_QUERIES: Record<BusinessQuestion, QuestionSpec> = {
  monthly_revenue: {
    description: "Total paid/pending revenue by month (YYYY-MM).",
    usesLimit: true,
    sql: `
      SELECT
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM orders o
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY DATE_TRUNC('month', o.order_date)
      ORDER BY month ASC
      LIMIT $2
    `,
  },
  top_products_by_revenue: {
    description: "Top products ranked by total revenue.",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.name AS product_name,
        c.name AS category,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM order_items oi
      JOIN orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC
      LIMIT $2
    `,
  },
  top_products_by_units: {
    description: "Top products ranked by total units sold.",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.name AS product_name,
        SUM(oi.quantity)::int AS units_sold
      FROM order_items oi
      JOIN orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.product_id, p.name
      ORDER BY units_sold DESC
      LIMIT $2
    `,
  },
  best_customers: {
    description: "Top customers by total spend (excluding cancelled orders).",
    usesLimit: true,
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS total_spend
      FROM customers cu
      JOIN orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY total_spend DESC
      LIMIT $2
    `,
  },
  revenue_by_category: {
    description: "Total revenue and units sold per product category.",
    usesLimit: true,
    sql: `
      SELECT
        c.name AS category,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM order_items oi
      JOIN orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY c.name
      ORDER BY revenue DESC
      LIMIT $2
    `,
  },
  revenue_by_city: {
    description: "Total revenue grouped by customer city.",
    usesLimit: true,
    sql: `
      SELECT
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS revenue
      FROM customers cu
      JOIN orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.city
      ORDER BY revenue DESC
      LIMIT $2
    `,
  },
  average_order_value: {
    description: "Overall average order value and total non-cancelled orders.",
    usesLimit: false,
    sql: `
      WITH order_totals AS (
        SELECT
          o.order_id,
          SUM(oi.quantity * oi.unit_price_cents) AS total_cents
        FROM orders o
        JOIN order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled'
        GROUP BY o.order_id
      )
      SELECT
        COUNT(*)::int AS order_count,
        ROUND(AVG(total_cents) / 100.0, 2)::float AS average_order_value,
        ROUND(SUM(total_cents) / 100.0, 2)::float AS total_revenue
      FROM order_totals
    `,
  },
  repeat_customers: {
    description: "Customers with more than one order.",
    usesLimit: true,
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        COUNT(o.order_id)::int AS order_count
      FROM customers cu
      JOIN orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING COUNT(o.order_id) > 1
      ORDER BY order_count DESC, cu.name ASC
      LIMIT $2
    `,
  },
  recent_orders: {
    description: "Most recent orders with customer and order total.",
    usesLimit: true,
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.status,
        cu.name AS customer_name,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS order_total
      FROM orders o
      JOIN customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, o.status, cu.name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $2
    `,
  },
  order_status_breakdown: {
    description: "Order count and value grouped by status (paid, pending, cancelled).",
    usesLimit: false,
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float AS total_value
      FROM orders o
      JOIN order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY order_count DESC
    `,
  },
};

export const COMPARISON_QUERIES: Record<
  DesignComparison,
  {
    explanation: string;
    flatSql: string;
    normalizedSql: string;
  }
> = {
  customer_cities: {
    explanation:
      "In staging.flat_sales, customer_city is repeated on every row, so Karachi Foods appears in both Karachi and Lahore (an update anomaly). In 3NF, each customer has one row in customers.",
    flatSql: `
      SELECT
        customer_name,
        ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_seen,
        COUNT(*)::int AS row_count
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name
      ORDER BY customer_name
    `,
    normalizedSql: `
      SELECT
        name AS customer_name,
        ARRAY[city] AS cities_seen,
        1 AS row_count
      FROM customers
      WHERE org_id = $1
      ORDER BY name
    `,
  },
  monthly_revenue: {
    explanation:
      "In staging.flat_sales, multi-product cells (1NF violation) bundle two products into one row with a combined price, and category breakdowns are impossible without splitting text.",
    flatSql: `
      SELECT
        TO_CHAR(DATE_TRUNC('month', order_date), 'YYYY-MM') AS month,
        COUNT(*)::int AS row_count,
        ROUND(SUM(quantity * unit_price_cents) / 100.0, 2)::float AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND status <> 'cancelled'
      GROUP BY DATE_TRUNC('month', order_date)
      ORDER BY month
    `,
    normalizedSql: QUESTION_QUERIES.monthly_revenue.sql.replace("LIMIT $2", ""),
  },
  product_prices: {
    explanation:
      "In staging.flat_sales, multi-product rows mix two products into one cell ('Basmati Rice 5kg, Cooking Oil 5L') and product prices drift without a catalog. In 3NF, products holds catalog_price_cents while order_items keeps historical unit_price_cents.",
    flatSql: `
      SELECT
        product_name,
        ARRAY_AGG(DISTINCT unit_price_cents ORDER BY unit_price_cents) AS prices_seen_cents
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY product_name
    `,
    normalizedSql: `
      SELECT
        p.name AS product_name,
        p.catalog_price_cents,
        ARRAY_AGG(DISTINCT oi.unit_price_cents ORDER BY oi.unit_price_cents) AS historical_sale_prices_cents
      FROM products p
      LEFT JOIN order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, p.catalog_price_cents
      ORDER BY p.name
    `,
  },
};

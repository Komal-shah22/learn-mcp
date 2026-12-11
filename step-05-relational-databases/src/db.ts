import { Client } from "pg";

/**
 * Runs a callback with a fresh node-postgres Client.
 * Attaches an error listener to every Client so dropped connections are logged
 * instead of crashing the Worker request as an unhandled error.
 */
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err) => {
      console.error("Postgres client close error:", err);
    });
  }
}

/**
 * Copies the 'demo-org' sample dataset into a company's org_id if that company
 * has no customers yet, so a newly signed-in user immediately has data to query.
 */
export async function seedOrgFromDemo(
  client: Client,
  targetOrgId: string
): Promise<void> {
  if (targetOrgId === "demo-org") return;

  const existing = await client.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM customers WHERE org_id = $1",
    [targetOrgId]
  );
  if (Number(existing.rows[0]?.count ?? "0") > 0) {
    return;
  }

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, status,
         customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price_cents
       )
       SELECT
         $1, order_id, order_date, status,
         customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price_cents
       FROM staging.flat_sales
       WHERE org_id = 'demo-org'`,
      [targetOrgId]
    );

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers WHERE org_id = 'demo-org'
       ON CONFLICT DO NOTHING`,
      [targetOrgId]
    );

    await client.query(
      `INSERT INTO categories (org_id, category_id, name)
       SELECT $1, category_id, name
       FROM categories WHERE org_id = 'demo-org'
       ON CONFLICT DO NOTHING`,
      [targetOrgId]
    );

    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, catalog_price_cents)
       SELECT $1, product_id, category_id, name, catalog_price_cents
       FROM products WHERE org_id = 'demo-org'
       ON CONFLICT DO NOTHING`,
      [targetOrgId]
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM orders WHERE org_id = 'demo-org'
       ON CONFLICT DO NOTHING`,
      [targetOrgId]
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price_cents
       FROM order_items WHERE org_id = 'demo-org'
       ON CONFLICT DO NOTHING`,
      [targetOrgId]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

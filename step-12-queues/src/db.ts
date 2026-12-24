import { Client } from "pg";
import {
  assertTierBinding,
  ENTERPRISE_DB_BINDING,
  type TenantContext,
} from "./tenant";
import {
  SEED_COUNT_CUSTOMERS_SQL,
  SEED_INSERT_CATEGORY_SQL,
  SEED_INSERT_CUSTOMER_SQL,
  SEED_INSERT_ORDER_ITEM_SQL,
  SEED_INSERT_ORDER_SQL,
  SEED_INSERT_PRODUCT_SQL,
  SEED_SELECT_CATEGORIES_SQL,
  SEED_SELECT_CUSTOMERS_SQL,
  SEED_SELECT_ORDER_ITEMS_SQL,
  SEED_SELECT_ORDERS_SQL,
  SEED_SELECT_PRODUCTS_SQL,
} from "./sales-queries";

/** The small database surface tools and services may use. */
export interface TenantDb {
  query<T>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<{ rows: T[]; rowCount: number }>;
}

/** Opens the tenant's database, sets the company for one transaction, runs fn. */
export type TenantRunner = <T>(
  ctx: TenantContext,
  fn: (db: TenantDb) => Promise<T>
) => Promise<T>;

export interface HyperdriveEnv {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
}

/**
 * The Worker must reach Neon through a Hyperdrive binding, never through an
 * owner DATABASE_URL. Hyperdrive pools connections and keeps the connector role
 * (least privilege) in front of Postgres.
 */
export function getConnectionString(env: HyperdriveEnv): string {
  const conn = env.HYPERDRIVE?.connectionString;
  if (!conn) {
    throw new Error(
      "HYPERDRIVE binding is not configured. For local development set " +
        "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE to the shared connector's connection string."
    );
  }
  return conn;
}

/**
 * The tenant router: the one place that turns a tenant context into the right
 * database connection. Tools never test the tier themselves.
 */
export function getConnectionStringFor(
  env: HyperdriveEnv,
  ctx: TenantContext
): string {
  assertTierBinding(ctx.tier, ctx.databaseBinding);

  if (ctx.tier === "enterprise") {
    if (ctx.databaseBinding !== ENTERPRISE_DB_BINDING) {
      throw new Error("Enterprise tenant is not bound to the enterprise database.");
    }
    const conn = env.HYPERDRIVE_ENTERPRISE?.connectionString;
    if (!conn) {
      throw new Error(
        "HYPERDRIVE_ENTERPRISE binding is not configured. For local development set " +
          "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE to the dedicated connector's connection string."
      );
    }
    return conn;
  }

  return getConnectionString(env);
}

function postgresErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "unknown";
}

/**
 * Logs only the Postgres error code. We deliberately never log messages,
 * details, hints or parameters: Postgres can put row values (for example a
 * duplicated email) inside an error message, and logs are shared.
 */
function logPostgresError(scope: string, err: unknown, orgId?: string): void {
  const tenant = orgId ? `org:${orgId} ` : "";
  console.error(`${tenant}${scope}: postgres error code=${postgresErrorCode(err)}`);
}

function asTenantDb(client: Client): TenantDb {
  return {
    async query<T>(sql: string, params?: readonly unknown[]) {
      const result = await client.query(sql, params as unknown[] | undefined);
      return {
        rows: result.rows as T[],
        rowCount: result.rowCount ?? 0,
      };
    },
  };
}

/**
 * Runs a callback inside one transaction with app.tenant_id set locally via
 * set_config('app.tenant_id', $1, true).
 *
 * is_local=true is the important part: Postgres clears the setting at
 * COMMIT/ROLLBACK, so a pooled Hyperdrive connection never carries a company
 * into the next tool call (book lesson 19.9).
 */
export async function forTenant<T>(
  connectionString: string,
  orgId: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (err) =>
    logPostgresError("Postgres client error", err, orgId)
  );

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch((err) => {
      logPostgresError("Postgres client close error", err, orgId);
    });
  }
}

/** The production runner. The tenant router chooses shared or dedicated. */
export function createTenantRunner(env: HyperdriveEnv): TenantRunner {
  return (ctx, fn) =>
    forTenant(getConnectionStringFor(env, ctx), ctx.orgId, (client) =>
      fn(asTenantDb(client))
    );
}

/**
 * Copies the 'demo-org' sample dataset into targetOrgId. This is only used by
 * the manual `npm run db:seed` script, never by a tool call: tools must not read
 * another company's rows, even demo rows.
 *
 * The caller MUST have an open transaction. seedOrgFromDemo changes the
 * transaction-local app.tenant_id while it reads demo-org and writes targetOrgId,
 * so FORCE ROW LEVEL SECURITY still applies to a non-BYPASSRLS role.
 */
export async function seedOrgFromDemo(
  client: Client,
  targetOrgId: string
): Promise<void> {
  if (targetOrgId === "demo-org") return;

  await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);
  const existing = await client.query<{ count: string }>(
    SEED_COUNT_CUSTOMERS_SQL,
    [targetOrgId]
  );
  if (Number(existing.rows[0]?.count ?? "0") > 0) {
    return;
  }

  // Read the sample rows under the demo-org tenant.
  await client.query("SELECT set_config('app.tenant_id', 'demo-org', true)");
  const [customers, categories, products, orders, orderItems] =
    await Promise.all([
      client.query(SEED_SELECT_CUSTOMERS_SQL, ["demo-org"]),
      client.query(SEED_SELECT_CATEGORIES_SQL, ["demo-org"]),
      client.query(SEED_SELECT_PRODUCTS_SQL, ["demo-org"]),
      client.query(SEED_SELECT_ORDERS_SQL, ["demo-org"]),
      client.query(SEED_SELECT_ORDER_ITEMS_SQL, ["demo-org"]),
    ]);

  // Switch back to the target tenant before inserting, so WITH CHECK accepts
  // every new row.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);

  for (const r of customers.rows) {
    await client.query(SEED_INSERT_CUSTOMER_SQL, [
      targetOrgId,
      r.customer_id,
      r.name,
      r.email,
      r.city,
    ]);
  }
  for (const r of categories.rows) {
    await client.query(SEED_INSERT_CATEGORY_SQL, [
      targetOrgId,
      r.category_id,
      r.name,
    ]);
  }
  for (const r of products.rows) {
    await client.query(SEED_INSERT_PRODUCT_SQL, [
      targetOrgId,
      r.product_id,
      r.category_id,
      r.name,
      r.catalog_price_cents,
      r.description,
    ]);
  }
  for (const r of orders.rows) {
    await client.query(SEED_INSERT_ORDER_SQL, [
      targetOrgId,
      r.order_id,
      r.customer_id,
      r.order_date,
      r.status,
    ]);
  }
  for (const r of orderItems.rows) {
    await client.query(SEED_INSERT_ORDER_ITEM_SQL, [
      targetOrgId,
      r.order_id,
      r.line_no,
      r.product_id,
      r.quantity,
      r.unit_price_cents,
    ]);
  }
}

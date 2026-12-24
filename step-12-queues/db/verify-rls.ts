import { Client } from "pg";
import { forTenant } from "../src/db";
import {
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  CREATE_ORDER_SELECT_CUSTOMER_SQL,
  CREATE_ORDER_SELECT_PRODUCTS_SQL,
  LIST_ORDERS_SQL,
  SETTINGS_SELECT_SQL,
  SETTINGS_UPSERT_SQL,
  SUMMARY_GROUP_BY,
  SUMMARY_QUERIES,
} from "../src/sales-queries";
import {
  IMPORT_COUNTS_SQL,
  IMPORT_INSERT_SQL,
  IMPORT_ROWS_SELECT_SQL,
  IMPORT_SELECT_SQL,
} from "../src/imports-queries";
import { POLICY_SEARCH_SQL } from "../src/retrieval-queries";
import { requireEnv } from "./env";
import { isScopedByOrgId, looksLikeBusinessQuery } from "./query-check";

/**
 * Step 10 proof script (book lessons 19.12 and 19.16), carried over from step 09.
 *
 *   ALLOW_DB_WRITES=1 npm run db:verify            # shared data matrix
 *   ALLOW_DB_WRITES=1 npm run db:verify:self-test  # planted-bug self test
 *   ALLOW_DB_WRITES=1 npm run db:verify:enterprise # dedicated tenant matrix
 *
 * Run this against a DEVELOPMENT Neon branch. It writes temporary rows under
 * org ids starting with "rls-matrix" and always cleans them up. The self-test
 * only creates and drops a temporary schema.
 */

const TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "company_settings",
  "company_playbook",
  "policy_documents",
  "policy_passages",
  "imports",
  "import_rows",
] as const;
type TableName = (typeof TABLES)[number];

/** A unit vector with the model's width; a zero vector makes cosine undefined. */
function unitVector(): string {
  const vector = new Array(1024).fill(0);
  vector[0] = 1;
  return `[${vector.join(",")}]`;
}

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const orgA = `rls-matrix-a-${runId}`;
const orgB = `rls-matrix-b-${runId}`;

interface TenantData {
  customer: string;
  category: string;
  product: string;
  order: string;
  date: string;
  month: string;
  customerName: string;
  productName: string;
  categoryName: string;
  email: string;
  policyDocument: string;
  policyPassage: string;
  importId: string;
}

let failed = 0;

function passCheck(name: string): void {
  console.log(`PASS  ${name}`);
}

function failCheck(name: string, detail: string): void {
  failed += 1;
  console.error(`FAIL  ${name}: ${detail}`);
}

function check(name: string, condition: boolean, detail = "condition was false"): void {
  if (condition) passCheck(name);
  else failCheck(name, detail);
}

function note(message: string): void {
  console.log(`NOTE  ${message}`);
}

function pgCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error(`Postgres client error code=${pgCode(err) ?? "unknown"}`);
  });
  await client.connect();
  return client;
}

async function expectPgError(
  name: string,
  fn: () => Promise<unknown>,
  allowedCodes: string[] = ["42501"]
): Promise<void> {
  try {
    await fn();
    failCheck(name, "the query succeeded but Postgres should have refused it");
  } catch (err) {
    const code = pgCode(err);
    if (code && allowedCodes.includes(code)) passCheck(name);
    else failCheck(name, `unexpected Postgres error code ${code ?? "unknown"}`);
  }
}

function tenantData(prefix: "a" | "b"): TenantData {
  return {
    customer: `cust-${prefix}-${runId}`,
    category: `cat-${prefix}-${runId}`,
    product: `prod-${prefix}-${runId}`,
    order: `ORD-${prefix.toUpperCase()}-${runId}`,
    // Far future dates keep this test order on the first page of list_orders.
    date: prefix === "a" ? "2099-01-15" : "2099-02-15",
    month: prefix === "a" ? "2099-01" : "2099-02",
    customerName: `Customer ${prefix.toUpperCase()} ${runId}`,
    productName: `Product ${prefix.toUpperCase()} ${runId}`,
    categoryName: `Category ${prefix.toUpperCase()} ${runId}`,
    email: `${prefix}-${runId}@example.com`,
    policyDocument: `doc-${prefix}-${runId}`,
    policyPassage: `Passage ${prefix.toUpperCase()} ${runId}`,
    importId: `imp-${prefix}-${runId}`,
  };
}

async function checkRole(owner: Client): Promise<void> {
  const role = await owner.query<{
    rolcanlogin: boolean;
    rolbypassrls: boolean;
    rolsuper: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
  }>(
    `SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb
     FROM pg_roles WHERE rolname = 'stockroom_connector'`
  );

  const row = role.rows[0];
  if (!row) {
    failCheck(
      "stockroom_connector exists",
      "role not found; run npm run db:migrate first"
    );
    return;
  }

  check("stockroom_connector can log in", row.rolcanlogin === true);
  check("stockroom_connector has NOBYPASSRLS", row.rolbypassrls === false);
  check("stockroom_connector is not a superuser", row.rolsuper === false);
  check("stockroom_connector cannot create roles", row.rolcreaterole === false);
  check("stockroom_connector cannot create databases", row.rolcreatedb === false);

  const memberships = await owner.query<{ rolname: string }>(
    `SELECT granted.rolname
     FROM pg_auth_members m
     JOIN pg_roles granted ON granted.oid = m.roleid
     JOIN pg_roles member ON member.oid = m.member
     WHERE member.rolname = 'stockroom_connector'`
  );
  check(
    "stockroom_connector inherits no roles (not neon_superuser)",
    (memberships.rowCount ?? 0) === 0,
    `memberships: ${memberships.rows.map((r) => r.rolname).join(", ")}`
  );

  const ownerRole = await owner.query<{ rolbypassrls: boolean }>(
    "SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user"
  );
  if (ownerRole.rows[0]?.rolbypassrls) {
    note(
      "The owner role has BYPASSRLS because Neon grants neon_superuser to project owners. " +
        "That is expected: the owner only runs migrations/seeds, while the Worker uses stockroom_connector."
    );
  }
}

async function checkRlsMetadata(owner: Client): Promise<void> {
  const orgTables = await owner.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN information_schema.columns col
       ON col.table_schema = n.nspname AND col.table_name = c.relname
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND col.column_name = 'org_id'
     ORDER BY c.relname`
  );

  check(
    "at least one business table with org_id exists",
    (orgTables.rowCount ?? 0) > 0
  );

  for (const { relname } of orgTables.rows) {
    const rls = await owner.query<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relrowsecurity, relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1`,
      [relname]
    );
    const flags = rls.rows[0];
    check(`RLS enabled on ${relname}`, flags?.relrowsecurity === true);
    check(`RLS forced on ${relname}`, flags?.relforcerowsecurity === true);
    if (flags && (!flags.relrowsecurity || !flags.relforcerowsecurity)) {
      failCheck(
        `${relname} must ENABLE and FORCE RLS`,
        `relrowsecurity=${String(flags.relrowsecurity)}, relforcerowsecurity=${String(flags.relforcerowsecurity)}`
      );
    }

    const policy = await owner.query<{
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT qual, with_check
       FROM pg_policies
       WHERE schemaname = 'public' AND tablename = $1 AND policyname = 'tenant_isolation'`,
      [relname]
    );
    const row = policy.rows[0];
    check(
      `${relname} policy has USING app.tenant_id`,
      Boolean(row?.qual?.includes("app.tenant_id"))
    );
    check(
      `${relname} policy has WITH CHECK app.tenant_id`,
      Boolean(row?.with_check?.includes("app.tenant_id"))
    );

    const truncate = await owner.query<{ allowed: boolean }>(
      "SELECT has_table_privilege('stockroom_connector', $1, 'TRUNCATE') AS allowed",
      [`public.${relname}`]
    );
    check(
      `connector has no TRUNCATE on ${relname}`,
      truncate.rows[0]?.allowed === false
    );

    const ownerTruncate = await owner.query<{ allowed: boolean }>(
      "SELECT has_table_privilege(current_user, $1, 'TRUNCATE') AS allowed",
      [`public.${relname}`]
    );
    check(
      `owner has no TRUNCATE on ${relname}`,
      ownerTruncate.rows[0]?.allowed === false
    );
  }

  for (const table of TABLES) {
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"] as const) {
      const allowed = await owner.query<{ allowed: boolean }>(
        "SELECT has_table_privilege('stockroom_connector', $1, $2) AS allowed",
        [`public.${table}`, privilege]
      );
      check(
        `connector has ${privilege} on ${table}`,
        allowed.rows[0]?.allowed === true
      );
    }
  }

  for (const [table, column, expected] of [
    ["policy_passages", "embedding", "vector(1024)"],
    ["products", "description_embedding", "vector(1024)"],
  ] as const) {
    const type = await owner.query<{ column_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS column_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1
         AND a.attname = $2 AND a.attnum > 0`,
      [table, column]
    );
    check(
      `${table}.${column} is ${expected}`,
      type.rows[0]?.column_type === expected,
      `found ${type.rows[0]?.column_type ?? "missing"}`
    );
  }

  const vectorIndexes = await owner.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef
     FROM pg_indexes
     WHERE schemaname = 'public'
       AND tablename IN ('policy_passages', 'products')
       AND indexdef ILIKE '%hnsw%'`
  );
  check(
    "policy_passages has an HNSW cosine index",
    vectorIndexes.rows.some(
      (row) =>
        row.indexdef.includes("policy_passages") &&
        row.indexdef.includes("vector_cosine_ops")
    )
  );
  check(
    "products has an HNSW cosine index for descriptions",
    vectorIndexes.rows.some(
      (row) =>
        row.indexdef.includes("description_embedding") &&
        row.indexdef.includes("vector_cosine_ops")
    )
  );

  const schemaCreate = await owner.query<{ allowed: boolean }>(
    "SELECT has_schema_privilege('stockroom_connector', 'public', 'CREATE') AS allowed"
  );
  check(
    "connector cannot CREATE objects in public",
    schemaCreate.rows[0]?.allowed === false
  );

  const stagingExists = await owner.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'staging') AS present"
  );
  if (stagingExists.rows[0]?.present) {
    const stagingUsage = await owner.query<{ allowed: boolean }>(
      "SELECT has_schema_privilege('stockroom_connector', 'staging', 'USAGE') AS allowed"
    );
    check(
      "connector cannot USE the staging schema",
      stagingUsage.rows[0]?.allowed === false
    );
  } else {
    note("staging schema does not exist; skipped the staging privilege check.");
  }

  const securityDefiner = await owner.query<{
    proname: string;
    can_execute: boolean;
  }>(
    `SELECT p.proname,
            has_function_privilege('stockroom_connector', p.oid, 'EXECUTE') AS can_execute
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef`
  );
  check(
    "no SECURITY DEFINER function is executable by the connector",
    securityDefiner.rows.every((r) => !r.can_execute),
    securityDefiner.rows
      .filter((r) => r.can_execute)
      .map((r) => r.proname)
      .join(", ")
  );

  const views = await owner.query<{
    relname: string;
    relkind: string;
    options: string[] | null;
    can_select: boolean;
  }>(
    `SELECT c.relname, c.relkind, c.reloptions AS options,
            has_table_privilege('stockroom_connector', c.oid, 'SELECT') AS can_select
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')`
  );

  if ((views.rowCount ?? 0) === 0) {
    passCheck("no views or materialized views in public");
  }

  for (const view of views.rows) {
    if (!view.can_select) {
      passCheck(`view ${view.relname} is not readable by the connector`);
      continue;
    }
    const isInvoker =
      view.relkind === "v" &&
      (view.options ?? []).includes("security_invoker=true");
    check(
      `view ${view.relname} is security_invoker`,
      isInvoker,
      "a view readable by the connector must run with the caller's rights"
    );
  }
}

async function checkLocalTenantSetting(connectorUrl: string): Promise<void> {
  const raw = await connect(connectorUrl);
  try {
    await raw.query("BEGIN");
    await raw.query(
      "SELECT set_config('app.tenant_id', 'selftest-local', true)"
    );
    const inside = await raw.query<{ tenant: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS tenant"
    );
    check(
      "app.tenant_id is visible inside its transaction",
      inside.rows[0]?.tenant === "selftest-local"
    );

    await raw.query("COMMIT");
    const afterCommit = await raw.query<{ tenant: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS tenant"
    );
    check(
      "app.tenant_id is cleared after COMMIT (transaction-local)",
      afterCommit.rows[0]?.tenant === null ||
        afterCommit.rows[0]?.tenant === ""
    );
  } catch (err) {
    await raw.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await raw.end().catch(() => {});
  }

  // A second connection must never see the previous transaction's company.
  const fresh = await connect(connectorUrl);
  try {
    const setting = await fresh.query<{ tenant: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS tenant"
    );
    check(
      "a fresh pooled connection starts with no company",
      setting.rows[0]?.tenant === null || setting.rows[0]?.tenant === ""
    );
  } finally {
    await fresh.end().catch(() => {});
  }
}

async function checkFailClosed(connectorUrl: string): Promise<void> {
  const raw = await connect(connectorUrl);
  try {
    const setting = await raw.query<{ tenant: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS tenant"
    );
    check(
      "app.tenant_id is unset on a raw connector connection",
      setting.rows[0]?.tenant === null || setting.rows[0]?.tenant === ""
    );

    const count = await raw.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM public.customers"
    );
    check(
      "no tenant set fails closed (zero customers)",
      count.rows[0]?.n === 0
    );

    const insert = await raw.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, 'No Tenant', $3, 'Nowhere')`,
      [`no-tenant-${runId}`, `no-tenant-${runId}`, `no-tenant-${runId}@example.com`]
    );
    // If the insert unexpectedly succeeds, clean it up and fail the check.
    await raw.query("DELETE FROM public.customers WHERE org_id = $1", [
      `no-tenant-${runId}`,
    ]);
    failCheck(
      "no tenant set refuses writes",
      `the insert succeeded (rowCount=${insert.rowCount ?? 0}); WITH CHECK is not failing closed`
    );
  } catch (err) {
    const code = pgCode(err);
    if (code === "42501") passCheck("no tenant set refuses writes");
    else failCheck("no tenant set refuses writes", `unexpected error code ${code ?? "unknown"}`);
  } finally {
    await raw.end();
  }
}

async function seedTenant(
  owner: Client,
  orgId: string,
  data: TenantData
): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await owner.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
      [orgId, data.customer, data.customerName, data.email, "Test City"]
    );
    await owner.query(
      "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3)",
      [orgId, data.category, data.categoryName]
    );
    await owner.query(
      "INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price_cents) VALUES ($1, $2, $3, $4, $5)",
      [orgId, data.product, data.category, data.productName, 1234]
    );
    await owner.query(
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, 'paid')",
      [orgId, data.order, data.customer, data.date]
    );
    await owner.query(
      "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, 1, $3, 2, 1234)",
      [orgId, data.order, data.product]
    );
    await owner.query(
      `INSERT INTO public.company_settings
         (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_by)
       VALUES ($1, 'USD', 1, 500000, 'verify-rls')
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId]
    );
    await owner.query(
      `INSERT INTO public.company_playbook (org_id, updated_by)
       VALUES ($1, 'verify-rls')
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId]
    );
    await owner.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by)
       VALUES ($1, $2, $3, 'verify-rls')`,
      [orgId, data.policyDocument, `Document ${data.policyDocument}`]
    );
    await owner.query(
      `INSERT INTO public.policy_passages
         (org_id, document_id, line_no, content, embedding)
       VALUES ($1, $2, 1, $3, $4::vector)`,
      [orgId, data.policyDocument, data.policyPassage, unitVector()]
    );
    await owner.query(
      `INSERT INTO public.imports
         (org_id, import_id, created_by, row_count, batch_count)
       VALUES ($1, $2, $3, 1, 1)`,
      [orgId, data.importId, `verify-${orgId}`]
    );
    await owner.query(
      `INSERT INTO public.import_rows (org_id, import_id, row_no)
       VALUES ($1, $2, 1)`,
      [orgId, data.importId]
    );
    await owner.query("COMMIT");
  } catch (err) {
    await owner.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function cleanupOrg(owner: Client, orgId: string): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await owner.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.company_playbook WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.imports WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.policy_passages WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
    await owner.query("COMMIT");
  } catch (err) {
    await owner.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function runDataMatrix(
  connectorUrl: string,
  dataA: TenantData,
  dataB: TenantData
): Promise<void> {
  for (const table of TABLES) {
    const rows = await forTenant(connectorUrl, orgA, (client) =>
      client
        .query<{ org_id: string }>(`SELECT * FROM public.${table}`)
        .then((r) => r.rows)
    );
    check(
      `${table}: tenant A sees no tenant B rows`,
      rows.every((row) => row.org_id !== orgB)
    );

    const bCount = await forTenant(connectorUrl, orgA, (client) =>
      client
        .query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM public.${table} WHERE org_id = $1`,
          [orgB]
        )
        .then((r) => r.rows[0]?.n ?? -1)
    );
    check(`${table}: explicit tenant B filter returns 0`, bCount === 0);

    const updated = await forTenant(connectorUrl, orgA, (client) =>
      client
        .query(`UPDATE public.${table} SET org_id = org_id WHERE org_id = $1`, [
          orgB,
        ])
        .then((r) => r.rowCount ?? 0)
    );
    check(`${table}: tenant A cannot update tenant B rows`, updated === 0);

    const deleted = await forTenant(connectorUrl, orgA, (client) =>
      client
        .query(`DELETE FROM public.${table} WHERE org_id = $1`, [orgB])
        .then((r) => r.rowCount ?? 0)
    );
    check(`${table}: tenant A cannot delete tenant B rows`, deleted === 0);
  }

  const insertTests: Record<
    TableName,
    { sql: string; params: unknown[] }
  > = {
    customers: {
      sql: "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, 'Hack', $3, 'Hack')",
      params: [orgB, `hack-cust-${runId}`, `hack-cust-${runId}@example.com`],
    },
    categories: {
      sql: "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3)",
      params: [orgB, `hack-cat-${runId}`, `Hack Category ${runId}`],
    },
    products: {
      sql: "INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price_cents) VALUES ($1, $2, $3, $4, 100)",
      // Use tenant B's real category so only RLS can refuse this insert.
      params: [orgB, `hack-prod-${runId}`, dataB.category, `Hack Product ${runId}`],
    },
    orders: {
      sql: "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, '2099-02-15', 'pending')",
      // Use tenant B's real customer so only RLS can refuse this insert.
      params: [orgB, `HACK-ORD-${runId}`, dataB.customer],
    },
    order_items: {
      sql: "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, 99, $3, 1, 100)",
      // Use tenant B's real order and product so only RLS can refuse this insert.
      params: [orgB, dataB.order, dataB.product],
    },
    company_settings: {
      sql: "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_by) VALUES ($1, 'USD', 1, 100, 'hack')",
      params: [orgB],
    },
    company_playbook: {
      sql: "INSERT INTO public.company_playbook (org_id, target_period, reporting_focus, narrative_prompt, updated_by) VALUES ($1, 'Hack', 'Hack', 'Hack', 'hack')",
      params: [orgB],
    },
    policy_documents: {
      sql: "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, 'Hack', 'hack')",
      params: [orgB, `hack-doc-${runId}`],
    },
    policy_passages: {
      // Use tenant B's real document so only RLS can refuse this insert.
      sql: "INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding) VALUES ($1, $2, 99, 'Hack', $3::vector)",
      params: [orgB, dataB.policyDocument, unitVector()],
    },
    imports: {
      sql: "INSERT INTO public.imports (org_id, import_id, created_by, row_count, batch_count) VALUES ($1, $2, 'hack', 1, 1)",
      params: [orgB, `hack-imp-${runId}`],
    },
    import_rows: {
      // Use tenant B's real import so only RLS can refuse this insert.
      sql: "INSERT INTO public.import_rows (org_id, import_id, row_no) VALUES ($1, $2, 2)",
      params: [orgB, dataB.importId],
    },
  };

  for (const table of TABLES) {
    const spec = insertTests[table];
    await expectPgError(`${table}: insert for tenant B is refused`, () =>
      forTenant(connectorUrl, orgA, (client) => client.query(spec.sql, spec.params))
    );
  }

  await expectPgError("customers: moving an own row to tenant B is refused", () =>
    forTenant(connectorUrl, orgA, (client) =>
      client.query(
        "UPDATE public.customers SET org_id = $1 WHERE org_id = $2 AND customer_id = $3",
        [orgB, orgA, dataA.customer]
      )
    )
  );

  await expectPgError("connector cannot TRUNCATE orders", () =>
    forTenant(connectorUrl, orgA, (client) =>
      client.query("TRUNCATE TABLE public.orders")
    )
  );

  await expectPgError("connector cannot CREATE a table", () =>
    forTenant(connectorUrl, orgA, (client) =>
      client.query(`CREATE TABLE public.rls_hack_${runId} (id int)`)
    )
  );

  const stagingExists = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ present: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'staging') AS present"
      )
      .then((r) => r.rows[0]?.present ?? false)
  );
  if (stagingExists) {
    await expectPgError("connector cannot read staging.flat_sales", () =>
      forTenant(connectorUrl, orgA, (client) =>
        client.query("SELECT * FROM staging.flat_sales LIMIT 1")
      )
    );
  }
}

async function checkAlternatingTenants(
  connectorUrl: string,
  orderA: string,
  orderB: string
): Promise<void> {
  const leaks: string[] = [];
  for (let i = 0; i < 20; i++) {
    const tenant = i % 2 === 0 ? orgA : orgB;
    const otherOrder = i % 2 === 0 ? orderB : orderA;
    const count = await forTenant(connectorUrl, tenant, (client) =>
      client
        .query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM public.orders WHERE order_id = $1",
          [otherOrder]
        )
        .then((r) => r.rows[0]?.n ?? -1)
    );
    if (count !== 0) leaks.push(`call ${i} saw ${count}`);
  }

  check(
    "20 alternating tenant calls never see the other company's order",
    leaks.length === 0,
    leaks.join(", ")
  );
}

async function runToolQueries(
  connectorUrl: string,
  dataA: TenantData,
  dataB: TenantData
): Promise<void> {
  const listRows = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ order_id: string }>(LIST_ORDERS_SQL, [
        orgA,
        null,
        null,
        null, // customerId
        null, // productId
        null, // status
        null, // cursorDate
        null, // cursorId
        10,
      ])
      .then((r) => r.rows)
  );
  check(
    "list_orders returns tenant A's order",
    listRows.some((row) => row.order_id === dataA.order)
  );
  check(
    "list_orders excludes tenant B's order",
    listRows.every((row) => row.order_id !== dataB.order)
  );

  for (const groupBy of SUMMARY_GROUP_BY) {
    const rows = await forTenant(connectorUrl, orgA, (client) =>
      client
        .query(SUMMARY_QUERIES[groupBy].sql, [orgA, 25])
        .then((r) => r.rows)
    );
    const text = JSON.stringify(rows);
    check(
      `summary ${groupBy} excludes tenant B`,
      !text.includes(dataB.customerName) &&
        !text.includes(dataB.productName) &&
        !text.includes(dataB.month)
    );
  }

  const settingsRows = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ currency: string; sales_threshold_cents: number | string }>(
        SETTINGS_SELECT_SQL,
        [orgA]
      )
      .then((r) => r.rows)
  );
  check(
    "company settings read returns tenant A's row",
    settingsRows.length === 1 && settingsRows[0]?.currency === "USD"
  );

  const otherTenantSettings = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query(SETTINGS_SELECT_SQL, [orgB])
      .then((r) => r.rowCount ?? 0)
  );
  check(
    "company settings cannot read tenant B's row",
    otherTenantSettings === 0
  );

  await forTenant(connectorUrl, orgA, (client) =>
    client.query(SETTINGS_UPSERT_SQL, [orgA, "EUR", 7, 750000, "verify-rls"])
  );
  const updatedSettings = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ currency: string; fiscal_year_start_month: number }>(
        SETTINGS_SELECT_SQL,
        [orgA]
      )
      .then((r) => r.rows[0])
  );
  check(
    "company settings upsert stays inside tenant A",
    updatedSettings?.currency === "EUR" &&
      Number(updatedSettings.fiscal_year_start_month) === 7
  );

  const policyRows = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ documentId: string; line: number; content: string }>(
        POLICY_SEARCH_SQL,
        [orgA, unitVector(), 3]
      )
      .then((r) => r.rows)
  );
  check(
    "search_sales_policy returns tenant A's passage",
    policyRows.some((row) => row.content === dataA.policyPassage)
  );
  check(
    "search_sales_policy excludes tenant B's passage",
    policyRows.every((row) => row.content !== dataB.policyPassage)
  );

  const createdOrderId = await forTenant(connectorUrl, orgA, async (client) => {
    const customer = await client.query(CREATE_ORDER_SELECT_CUSTOMER_SQL, [
      orgA,
      dataA.customer,
    ]);
    if (customer.rowCount !== 1) throw new Error("tenant A customer missing");

    const product = await client.query<{ catalog_price_cents: number }>(
      CREATE_ORDER_SELECT_PRODUCTS_SQL,
      [orgA, [dataA.product]]
    );
    if (product.rowCount !== 1) throw new Error("tenant A product missing");

    const orderId = `ORD-CREATE-${runId}`;
    await client.query(CREATE_ORDER_INSERT_ORDER_SQL, [
      orgA,
      orderId,
      dataA.customer,
      "2099-03-01",
      "pending",
    ]);
    await client.query(CREATE_ORDER_INSERT_ITEM_SQL, [
      orgA,
      orderId,
      1,
      dataA.product,
      2,
      product.rows[0].catalog_price_cents,
    ]);
    return orderId;
  });

  const createdOrg = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ org_id: string }>(
        "SELECT org_id FROM public.orders WHERE order_id = $1 AND org_id = $2",
        [createdOrderId, orgA]
      )
      .then((r) => r.rows[0]?.org_id)
  );
  check("create_order writes tenant A's org_id", createdOrg === orgA);

  const bCustomerRowCount = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query(CREATE_ORDER_SELECT_CUSTOMER_SQL, [orgA, dataB.customer])
      .then((r) => r.rowCount ?? 0)
  );
  check(
    "create_order cannot see tenant B's customer (same not-found path)",
    bCustomerRowCount === 0
  );

  const createdImport = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ import_id: string; status: string }>(IMPORT_INSERT_SQL, [
        orgA,
        `imp-create-${runId}`,
        "verify-rls",
        1,
        1,
      ])
      .then((r) => r.rows[0])
  );
  check(
    "bulk import insert writes tenant A's org_id and starts processing",
    createdImport?.import_id === `imp-create-${runId}` &&
      createdImport.status === "processing"
  );

  const importRows = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ import_id: string; created_by: string }>(IMPORT_SELECT_SQL, [
        orgA,
        dataA.importId,
      ])
      .then((r) => r.rows)
  );
  check(
    "import status select returns tenant A's import",
    importRows.length === 1 && importRows[0]?.import_id === dataA.importId
  );

  const otherImportRows = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query(IMPORT_SELECT_SQL, [orgA, dataB.importId])
      .then((r) => r.rows)
  );
  check(
    "import status select cannot see tenant B's import",
    otherImportRows.length === 0
  );

  const importRowStates = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ row_no: number; status: string }>(IMPORT_ROWS_SELECT_SQL, [
        orgA,
        dataA.importId,
        [1],
      ])
      .then((r) => r.rows)
  );
  check(
    "import_rows select returns tenant A's pending row",
    importRowStates.length === 1 &&
      Number(importRowStates[0]?.row_no) === 1 &&
      importRowStates[0]?.status === "pending"
  );

  const importCounts = await forTenant(connectorUrl, orgA, (client) =>
    client
      .query<{ total: number; pending: number; done: number; failed: number }>(
        IMPORT_COUNTS_SQL,
        [orgA, dataA.importId]
      )
      .then((r) => r.rows[0])
  );
  check(
    "import status counts stay inside tenant A's import",
    Number(importCounts?.total) === 1 &&
      Number(importCounts?.pending) === 1 &&
      Number(importCounts?.done) === 0 &&
      Number(importCounts?.failed) === 0
  );
}

async function tempMatrix(
  connectorUrl: string,
  schema: string,
  tenantB: string
): Promise<boolean> {
  let clean = true;

  const bCount = await forTenant(connectorUrl, "selftest-a", (client) =>
    client
      .query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM ${schema}.items WHERE org_id = $1`,
        [tenantB]
      )
      .then((r) => r.rows[0]?.n ?? -1)
  );
  if (bCount !== 0) clean = false;

  try {
    await forTenant(connectorUrl, "selftest-a", (client) =>
      client.query(`INSERT INTO ${schema}.items (org_id, id) VALUES ($1, $2)`, [
        tenantB,
        `hack-${Date.now()}-${Math.random()}`,
      ])
    );
    clean = false; // the WITH CHECK bug allowed a cross-tenant write
  } catch {
    // expected: RLS refused the write
  }

  return clean;
}

async function queryOutsideTenant(
  connectorUrl: string,
  table: string
): Promise<number> {
  const client = await connect(connectorUrl);
  try {
    const result = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM ${table}`
    );
    return result.rows[0]?.n ?? -1;
  } finally {
    await client.end();
  }
}

async function selfTest(owner: Client, connectorUrl: string): Promise<void> {
  const schema = `rls_selftest_${runId}`;

  await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await owner.query(`CREATE SCHEMA ${schema}`);
  try {
    await owner.query(
      `CREATE TABLE ${schema}.items (
         org_id text NOT NULL,
         id text NOT NULL,
         PRIMARY KEY (org_id, id)
       )`
    );
    await owner.query(`ALTER TABLE ${schema}.items ENABLE ROW LEVEL SECURITY`);
    await owner.query(`ALTER TABLE ${schema}.items FORCE ROW LEVEL SECURITY`);
    await owner.query(
      `CREATE POLICY tenant_isolation ON ${schema}.items
         FOR ALL TO PUBLIC
         USING (org_id = current_setting('app.tenant_id', true))
         WITH CHECK (org_id = current_setting('app.tenant_id', true))`
    );
    await owner.query(`GRANT USAGE ON SCHEMA ${schema} TO stockroom_connector`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.items TO stockroom_connector`
    );

    for (const [org, id] of [
      ["selftest-a", "1"],
      ["selftest-b", "2"],
    ] as const) {
      await owner.query("BEGIN");
      try {
        await owner.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
        await owner.query(
          `INSERT INTO ${schema}.items (org_id, id) VALUES ($1, $2)`,
          [org, id]
        );
        await owner.query("COMMIT");
      } catch (err) {
        await owner.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    check(
      "self-test: a correct policy passes the matrix",
      await tempMatrix(connectorUrl, schema, "selftest-b")
    );

    // Planted bug 1: a policy whose WITH CHECK is true.
    await owner.query(
      `ALTER POLICY tenant_isolation ON ${schema}.items WITH CHECK (true)`
    );
    check(
      "self-test: matrix catches WITH CHECK (true)",
      !(await tempMatrix(connectorUrl, schema, "selftest-b"))
    );
    await owner.query(
      `ALTER POLICY tenant_isolation ON ${schema}.items
         WITH CHECK (org_id = current_setting('app.tenant_id', true))`
    );
    await owner.query("BEGIN");
    try {
      await owner.query("SELECT set_config('app.tenant_id', 'selftest-b', true)");
      await owner.query(`DELETE FROM ${schema}.items WHERE id LIKE 'hack-%'`);
      await owner.query("COMMIT");
    } catch {
      await owner.query("ROLLBACK").catch(() => {});
    }

    // Planted bug 2: a query outside forTenant. The matrix expects tenant A's
    // row to be visible; with no tenant set, the row disappears.
    check(
      "self-test: query outside forTenant sees 0 rows (matrix catches it)",
      (await queryOutsideTenant(connectorUrl, `${schema}.items`)) === 0
    );

    // Planted bug 3: a query with no org_id filter. RLS still hides tenant B,
    // so the data matrix cannot see this bug; only the query check can.
    const noFilterRows = await forTenant(
      connectorUrl,
      "selftest-a",
      (client) =>
        client
          .query<{ org_id: string }>(`SELECT org_id FROM ${schema}.items`)
          .then((r) => r.rows)
    );
    check(
      "self-test: matrix cannot catch a missing org_id filter (RLS hides B)",
      noFilterRows.every((row) => row.org_id === "selftest-a")
    );

    const plantedMissingFilter = "SELECT order_id FROM public.orders";
    check(
      "self-test: query check catches the planted missing org_id filter",
      looksLikeBusinessQuery(plantedMissingFilter) &&
        !isScopedByOrgId(plantedMissingFilter)
    );
    check(
      "self-test: query check accepts a correctly scoped query",
      isScopedByOrgId(
        "SELECT order_id FROM public.orders WHERE org_id = $1"
      )
    );
  } finally {
    await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
  }
}

async function main(): Promise<void> {
  const selfTestMode = process.argv.includes("--self-test");
  const enterpriseMode = process.argv.includes("--enterprise");

  if (process.env.ALLOW_DB_WRITES !== "1") {
    console.error(
      "Refusing to write test rows. Run against your DEVELOPMENT Neon branch with ALLOW_DB_WRITES=1.\n" +
        "PowerShell: $env:ALLOW_DB_WRITES='1'; npm run db:verify"
    );
    process.exit(1);
  }

  const ownerUrl = requireEnv(
    enterpriseMode ? "DATABASE_URL_ENTERPRISE" : "DATABASE_URL"
  );
  const connectorUrl = requireEnv(
    enterpriseMode
      ? "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE"
      : "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"
  );

  console.log(
    `Running ${selfTestMode ? "planted-bug self test" : "data matrix"} for run ${runId}` +
      ` on the ${enterpriseMode ? "enterprise" : "shared"} database\n`
  );

  const owner = await connect(ownerUrl);
  try {
    await checkRole(owner);
    await checkRlsMetadata(owner);

    if (selfTestMode) {
      await selfTest(owner, connectorUrl);
    } else {
      const dataA = tenantData("a");
      const dataB = tenantData("b");

      await cleanupOrg(owner, orgA);
      await cleanupOrg(owner, orgB);
      await cleanupOrg(owner, `no-tenant-${runId}`);

      try {
        await seedTenant(owner, orgA, dataA);
        await seedTenant(owner, orgB, dataB);
        await runDataMatrix(connectorUrl, dataA, dataB);
        await runToolQueries(connectorUrl, dataA, dataB);
        await checkAlternatingTenants(connectorUrl, dataA.order, dataB.order);
      } finally {
        await cleanupOrg(owner, orgA);
        await cleanupOrg(owner, orgB);
      }

      await checkFailClosed(connectorUrl);
      await cleanupOrg(owner, `no-tenant-${runId}`);
      await checkLocalTenantSetting(connectorUrl);
    }
  } finally {
    await owner.end();
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log("\nAll RLS checks passed.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

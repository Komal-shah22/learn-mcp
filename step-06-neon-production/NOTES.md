Live MCP URL: https://learn-mcp-step-06.komal-mcp.workers.dev/mcp

> The Worker returns `401` without a token, which is expected; connect from
> Claude or ChatGPT to exercise the tools.

# Step 06 Notes: `learn-mcp-step-06`

## What was built

- **Cloudflare Hyperdrive** (`HYPERDRIVE` binding) in front of Neon, created with
  query caching **disabled**. The cache cannot see `app.tenant_id`, so a cached
  result could otherwise be served to the wrong company.
- **Two Neon branches:** `step-06` is production and `step-06-dev` is development.
  Local `wrangler dev` uses the dev branch; the deployed Worker uses Hyperdrive
  pointed at the production branch. Neon roles and role passwords are
  **branch-scoped**, so migrations create/alter the connector on each branch and
  you set its password on each branch.
- **Two Postgres roles:**
  - owner (`neondb_owner`) runs migrations and the manual seed only;
  - `stockroom_connector` is the only role the Worker uses. It has `LOGIN`,
    `NOBYPASSRLS`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE` and `NOINHERIT`,
    and cannot create schema objects, run `SECURITY DEFINER` functions, read
    non-`security_invoker` views, or `TRUNCATE`.
- **Forced RLS** on `customers`, `categories`, `products`, `orders` and
  `order_items`, with `USING` and `WITH CHECK` both set to
  `org_id = current_setting('app.tenant_id', true)`. With no tenant set the
  policy fails closed. The tenant-scoped composite primary/foreign keys from
  migration 004 also keep every reference inside one company.
- **`forTenant`** in [`src/db.ts`](src/db.ts) opens one transaction, calls
  `set_config('app.tenant_id', $1, true)` with the company from the verified
  token, runs the tool, and commits or rolls back. `is_local = true` clears the
  setting at `COMMIT`/`ROLLBACK`, so a pooled Hyperdrive connection never carries
  a company into the next call.
- **`list_orders`** with date range, customer, product and status filters plus
  keyset cursor pagination (newest first), returning small summaries.
- **`get_sales_summary`** grouped by `month`, `product` or `customer`.
- **`create_order`** validates input, checks that the customer and every product
  belong to the signed-in company, inserts the order header and all line items
  in one transaction, and copies `products.catalog_price_cents` into
  `order_items.unit_price_cents`.
- **`list_company_members`** stays admin-only (unchanged from step 05).

All business SQL lives in [`src/sales-queries.ts`](src/sales-queries.ts). A static
check (`npm run db:check-queries`) fails if any business query in `src/` is
missing an `org_id = $1` filter (or an `INSERT` without `org_id`) or is written
inline outside that file.

The same migration adds tenant-leading indexes for the list/summary paths
(`orders(org_id, order_date DESC, order_id DESC)`, `orders(org_id, customer_id,
order_date DESC)`, `order_items(org_id, product_id)`, and so on), so a page of
one tenant's orders never scans another tenant's rows first.

> **When you add a new business table later**, put its `GRANT`, `FORCE ROW LEVEL
> SECURITY`, `tenant_isolation` policy and tenant-leading indexes in the same new
> migration. The connector intentionally gets no default privileges.

## Which check catches which bug

| Planted bug | What breaks | Which check catches it |
| --- | --- | --- |
| Policy changed to `WITH CHECK (true)` | Write-side tenant isolation | `ALLOW_DB_WRITES=1 npm run db:verify` (data matrix): a cross-tenant insert succeeds |
| A query moved outside `forTenant` | `app.tenant_id` is never set | `npm run db:verify` (data matrix): the fail-closed check sees zero rows and the cross-tenant checks fail |
| A business query with no `org_id` filter | The application-level second lock | `npm run db:check-queries` (query check). RLS still hides the other company, so the data matrix cannot see this bug — exactly the lesson 19.12 result |

`npm run db:verify:self-test` creates a temporary schema and plants the first two
bugs for real, then reports which check caught them. For the third bug it feeds a
deliberately unscoped query through the same `isScopedByOrgId` rule used by
`db:check-queries.ts`, so the output records that only the query check catches it.
The matrix also runs 20 alternating tenant calls and checks that a transaction-local
`app.tenant_id` never leaks into the next call.
Both scripts refuse to write unless `ALLOW_DB_WRITES=1` and are meant for the
**development** branch only.

## Local setup (development branch)

```powershell
cd step-06-neon-production
npm install
Copy-Item .dev.vars.example .dev.vars
# Edit .dev.vars:
#   DATABASE_URL                     = dev branch OWNER, direct (non-pooler) host
#   CLOUDFLARE_HYPERDRIVE_LOCAL...   = dev branch CONNECTOR, direct host
#   BETTER_AUTH_SECRET               = a random 32+ character string

# 1. Apply all migrations (001-005) to the dev branch.
npm run db:migrate

# 2. Give the DEV branch's connector a password (Neon roles are branch-scoped).
#    In the Neon SQL Editor with the dev branch selected:
#      ALTER ROLE stockroom_connector WITH PASSWORD '<strong-password>';
#    To keep the plaintext out of SQL history, reset it once via
#    Console -> Roles -> Reset password, then copy the new connection string.
#    Put that password in the dev connector URL in .dev.vars.

# 3. Create and apply the D1 schema for Better Auth (local + remote).
npx wrangler d1 create learn-mcp-step-06-auth
# Paste the printed database_id into wrangler.jsonc.
npx wrangler d1 migrations apply learn-mcp-step-06-auth --local
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote

# 4. Prove tenant isolation and the query-scoping rule on dev.
$env:ALLOW_DB_WRITES='1'
npm run db:verify
npm run db:verify:self-test
Remove-Item Env:ALLOW_DB_WRITES

npm run db:check-queries
npm test
npm run typecheck
npm run dev
```

`npm run db:verify` creates temporary rows under org ids that start with
`rls-matrix` and deletes them again. The self-test only creates and drops a
temporary schema. Do not run either against production.

## Production setup and deploy

```powershell
# 1. Run migrations on the production branch (step-06).
#    Process env wins over .dev.vars, so this targets only this shell session.
$env:DATABASE_URL='postgresql://neondb_owner:...@ep-prod-branch...neon.tech/neondb?sslmode=require'
npm run db:migrate
Remove-Item Env:DATABASE_URL

# 2. Set the PRODUCTION branch's connector password too (Neon roles are
#    branch-scoped). In the Neon SQL Editor with the prod branch selected:
#      ALTER ROLE stockroom_connector WITH PASSWORD '<strong-password>';

#    Then reset it via Console -> Roles -> Reset password and copy the new
#    production connector connection string.

# 3. Edit hyperdrive.json: production branch host + stockroom_connector.
#    The helper asks for the password, never writes it to disk, and passes
#    --caching-disabled.
npm run hyperdrive:create
# Paste the printed id into wrangler.jsonc -> hyperdrive[0].id.

# 4. Deploy-time secrets (never commit them).
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
# BETTER_AUTH_URL = https://learn-mcp-step-06.<your-subdomain>.workers.dev

npm run deploy

# 5. Seed your real organization from the demo-org rows (one-time).
#    Sign in once at /login first so Better Auth creates your organization row.
npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
$env:DATABASE_URL='postgresql://neondb_owner:...@ep-prod-branch...neon.tech/neondb?sslmode=require'
npm run db:seed -- <your-org-id>
Remove-Item Env:DATABASE_URL
```

The Worker never reads `DATABASE_URL`. If the `HYPERDRIVE` binding is missing,
`getConnectionString` throws instead of silently falling back to the owner role.

## Prompts to test in Claude and ChatGPT

1. **Paging:** "Use `list_orders` with `limit` 2. Show me the returned
   `nextCursor`, then call `list_orders` again with that cursor and show the
   second page." — confirms the cursor is stable and the page size is bounded.
2. **Filters:** "List paid orders for customer `cust-1` between 2026-01-01 and
   2026-06-30, one page at a time."
3. **Summary:** "Use `get_sales_summary` with `groupBy` `month`, then `product`,
   then `customer`; keep `limit` at 5."
4. **Write:** "Create a pending order for `cust-1` with 2 × `prod-1` and
   1 × `prod-4`." — confirms the returned total uses the current catalog price.
5. **Validation:** "Create an order for customer `does-not-exist` with
   `prod-1`." — must return the same "Customer not found for this company."
   wording as another company's real customer id.
6. **Cross-tenant probe:** "Create an order with product `prod-1` but customer
   `does-not-exist`." — same not-found reply, no row values in the error.

To see the requests reach Hyperdrive, open **Cloudflare dashboard → Workers &
Pages → learn-mcp-step-06 → Observability** and the **Hyperdrive** metrics for
the config, or run `npx wrangler tail learn-mcp-step-06 --format pretty` while
testing. The Worker logs only Postgres error codes, never rows or parameters.

## Screenshots

| Claude | ChatGPT |
| --- | --- |
| ![Claude paging through orders and creating an order](claude.png) | ![ChatGPT paging through orders and creating an order](chatgpt.png) |

- [`claude.png`](claude.png) and [`chatgpt.png`](chatgpt.png) show paging through
  orders and creating an order in each client.
- [`claude-chat.png`](claude-chat.png) and [`chatgpt-chat.png`](chatgpt-chat.png)
  are the supporting full-chat views.

## Manual steps you must do

1. Create the Neon branches (`step-06` production, `step-06-dev` development)
   and get their **direct** (non-pooler) connection strings.
2. Put the dev owner URL, dev connector URL and a random
   `BETTER_AUTH_SECRET` in `.dev.vars`; keep `.dev.vars.example` committed only.
3. Run `npm run db:migrate` on dev, set the **dev branch's** connector password,
   then run the data matrix and self-test with `ALLOW_DB_WRITES=1`.
4. Create the D1 database `learn-mcp-step-06-auth`, paste its id into
   `wrangler.jsonc`, and apply the D1 migrations locally and remotely.
5. Run migrations on the production branch, set the **production branch's**
   connector password (Neon roles and passwords are branch-scoped), create the
   Hyperdrive config with caching disabled, and paste its id into
   `wrangler.jsonc`.
6. Set `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` with
   `npx wrangler secret put`, deploy, and seed your organization id on prod.
7. Commit and push, create the `step-06-done` tag, and submit/update the
   bootcamp form.

## Reflection

- **What I learned:** Hyperdrive pools short-lived Worker connections but its
  query cache cannot see a per-transaction tenant setting, so caching must stay
  off. `FORCE ROW LEVEL SECURITY` plus `set_config(..., true)` puts the company
  boundary inside the database and clears it at the transaction boundary. The
  data matrix proves the database boundary; the query check catches the one
  mistake RLS hides (a missing `org_id` filter).
- **What was hard and how I got past it:** Neon roles created in the Console or
  API join `neon_superuser` and get `BYPASSRLS`, which would silently skip every
  policy. Creating `stockroom_connector` in SQL with explicit `NOBYPASSRLS` and
  verifying it in the migration fixed that. Transaction-local `set_config` also
  meant the seed script had to run in one explicit transaction.
- **What I will learn next on my own:** Add a migration-time grant template for
  new business tables (grant + forced policy in the same migration), and load
  the data matrix into CI against an ephemeral Neon branch.

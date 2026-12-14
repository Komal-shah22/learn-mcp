# Tenancy Decision Record — Stockroom MCP

Step 07 turns the Step 06 sales server into one deployment that serves many
companies. This document records the isolation-model choice, how the tenant
context travels through the server, and the cross-tenant tests that prove the
choice.

## 1. Isolation models compared

| | Shared schema + row-level security (pool) | Schema per tenant (bridge) | Database or Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **Isolation** | Application writes `org_id`; Postgres `FORCE ROW LEVEL SECURITY` enforces it. A missing filter is still blocked by RLS. | Each company has its own Postgres schema; the search path picks the schema. A missing schema switch can reach the public/default schema, so the switch must be central. | Strongest boundary: a separate database, role, connection string and Hyperdrive config. One company's mistake cannot read another's tables at all. |
| **Cost** | Lowest. One Neon branch, one Hyperdrive config, one set of compute and storage. | Medium. One database, but many schemas, grants and migrations to track. | Highest. Each tenant pays for its own branch/project, compute hours, storage and backup. |
| **Migrations** | One numbered migration set. Fast and easy to keep uniform. | The same migration must run once per schema, and a missed schema drifts silently. | The same numbered migration must run against every tenant database. `npm run db:migrate:tenants` automates the loop. |
| **Noisy neighbours** | Shared compute. One company's heavy queries can affect the others; per-company limits and Hyperdrive pooling help. | Shared compute, same problem as shared schema. | Isolated compute and connection pool. The enterprise customer cannot slow the shared pool. |
| **Backups and restore** | One backup for everyone. Restoring one company means a selective restore or a new branch and copy. | Same database backup; schema-level restore is awkward. | Per-tenant backup and point-in-time restore, which is often a compliance requirement. |
| **Compliance** | Good enough for most SMB customers when RLS is forced and audited. | Better logical separation, but still one database owner and one breach radius. | Easiest to explain to a large customer: their data is in their own database, under their own retention and region choices. |
| **Operational complexity** | Low. One registry row per company; one router decision. | High. Every query, migration and backup needs a schema switch. | Medium-high. The registry must store the binding and the migrations must fan out, but each database is simple. |

RLS does **not** cover `TRUNCATE`, so the connector role is denied `TRUNCATE` on
every business table. It has `NOBYPASSRLS`, `NOINHERIT`, no DDL and no default
privileges. A query missing `org_id` is caught by both RLS and the static
`npm run db:check-queries` scan.

## 2. Decision

**Use shared schema + forced row-level security for most companies, and a
dedicated Neon database behind its own Hyperdrive config for the enterprise
tier.** This is the classic pool-plus-silo split:

- Small distributors share the `HYPERDRIVE` config and the shared Neon database.
  They get one migration stream, low cost and the same code path.
- The large retailer gets `HYPERDRIVE_ENTERPRISE`, a dedicated Neon database and
  its own connector role. The registry row says `tier = 'enterprise'` and
  `databaseBinding = 'HYPERDRIVE_ENTERPRISE'`.
- A schema-per-tenant model was rejected: it has most of the migration burden of
  a database-per-tenant with weaker isolation and no separate backup.
- The router **fails closed**. An enterprise row can never fall back to the
  shared database, and a shared row can never be sent to the enterprise
  database. A missing enterprise binding throws instead of leaking into the
  shared tables.

The control-plane registry lives in **D1**, next to Better Auth, in the `tenant`
table:

```sql
tenant(orgId, tier, databaseBinding, createdAt, updatedAt)
```

D1 is used for routing metadata on purpose. The server must know which Neon
database to open *before* it can query a tenant database, and an enterprise
tenant's own database cannot be the place that stores the name of the database
it is. D1 is the auth/control plane; Neon holds business rows and settings.

The deployment config currently declares one dedicated enterprise binding,
which is enough for the Stockroom scenario (one large retailer). A second
enterprise customer would need either another binding and registry value or a
binding map keyed by tenant; that is a deployment concern, not a tool concern.

## 3. One tenant context per request

`src/tenant.ts` resolves this object once per HTTP request:

```ts
interface TenantContext {
  orgId: string;       // from the verified token / membership, never tool input
  userId: string;      // from the verified token
  role: string;        // re-read from the member table on every request
  tier: "shared" | "enterprise";
  databaseBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
  orgName: string;
}
```

The flow is:

1. `requireMcpAuth` verifies the OAuth access token and supplies the claims.
2. `claimsOrgId()` reads `org_id`, `organization_id` or
   `activeOrganizationId` from the verified claims. This is the company the
   user chose when they connected. A token speaks for one company for its whole
   life. If a token carries no company claim at all, the resolver falls back to
   the user's first membership by `createdAt`; that is still a server-side
   membership choice, never tool input.
3. `resolveTenantContext()` joins `member` → `organization` → `tenant` in D1.
   It checks that the user is still a member of that company **on every
   request** and reads the current role from the row, not from the token.
4. If the user has no row (removed, forged claim, or company switch they do not
   belong to), the request is refused with `403` before any tool is built.
5. The resolved context is closed over by every tool, resource and prompt
   handler. No handler accepts an `org_id`, `companyId`, `tenantId` or `userId`
   argument. `list_orders` and `create_order` accept business IDs such as
   `customerId` and `productId`, but those are scoped by `ctx.orgId` in SQL and
   by RLS in the database.

Membership decides **which** company's data may be touched. The freshly read
role decides **what** the user may do there. A demoted admin loses admin tools on
the next request even if their token still says `admin`; a removed member is
refused on their next request even though their token is still valid.

## 4. The tenant router and database boundary

`src/db.ts` exposes one router:

- `createTenantRunner(env)` returns a function that, for a resolved context,
  calls `getConnectionStringFor(env, ctx)`.
- Shared context → `env.HYPERDRIVE`.
- Enterprise context → `env.HYPERDRIVE_ENTERPRISE`.
- `assertTierBinding()` rejects every tier/binding mismatch.
- `forTenant()` opens a transaction and calls
  `set_config('app.tenant_id', $1, true)`. The `true` makes the setting
  transaction-local, so a pooled Hyperdrive connection never carries one
  company into the next request.
- Every business table has `ENABLE` and `FORCE ROW LEVEL SECURITY`, with
  `USING` and `WITH CHECK` both set to
  `org_id = current_setting('app.tenant_id', true)`. With no tenant set, the
  policy fails closed.
- Hyperdrive query caching is disabled in both `hyperdrive.json` and
  `hyperdrive-enterprise.json`, because the cache cannot see `app.tenant_id`.

Tools never test `tier` or choose a connection. They call the sales, settings or
directory service, and the service receives the same `TenantContext` from the
request. That is why the same `list_orders` and `create_order` code works for
both companies in the test suite.

### Migrations for every tenant

`db/migrate-tenants.ts` applies the same sorted `db/migrations/*.sql` files to:

- the shared database (`DATABASE_URL`), and
- the dedicated enterprise database (`DATABASE_URL_ENTERPRISE`).

```powershell
npm run db:migrate:tenants
```

Each database records applied files in `schema_migrations`. Add every future
tenant database to the `targets` list so no tenant drifts behind the shared
schema.

## 5. Per-company settings and KV keys

Settings live in Neon in `company_settings`, a normal business table with
`org_id`, forced RLS and a connector grant, added by
`db/migrations/006_company_settings.sql`. The fields are:

- `currency` (three-letter ISO code),
- `fiscal_year_start_month` (1–12),
- `sales_threshold_cents` (non-negative integer).

`get_company_settings` reads them. `update_company_settings` is admin-only,
writes inside the tenant transaction and clears the cache immediately. The KV key
is built only by the helper:

```ts
tenantKey(ctx, "settings") // org:<orgId>:settings
```

The cache lives for 60 seconds at most. The key always starts with `org:<orgId>:`,
so two companies can never share an entry even though they use one KV namespace.

## 6. Tenant-scoped helpers for later steps

`src/tenant.ts` provides the helpers every later feature must use:

- `tenantKey(ctx, ...parts)` → `org:<orgId>:<parts...>` for KV and R2 prefixes.
- `tenantObjectName(ctx, ...parts)` → `org:<orgId>[:parts]` for Durable Objects.
- `TenantEnvelope` → `{ orgId, userId, requestId }` for queue messages,
  Workflow params, tasks and events.
- `assertTenantEnvelope()` and `recheckTenantEnvelope()` refuse an envelope that
  does not match the resolved tenant, and re-check membership against D1 before
  consequential background work.

A later queue consumer or Workflow must carry the envelope, then call
`recheckTenantEnvelope()` before touching data. A stale message from a removed
member must be dropped, not retried forever.

## 7. Company life: invite, switch, remove, close

- **Create:** Better Auth's user-create hook creates a personal company, an
  admin membership and a `tenant` row with `tier = 'shared'`.
- **Invite:** `invite_member` is admin-only. The connector has an OAuth access
  token, not a browser session, so it does not call Better Auth organization
  plugin endpoints that require a session. Instead the tool re-checks the
  caller's current admin role and writes the same `invitation` row the plugin
  would write. The server sends **no email**; the tool returns an
  `/accept-invitation?id=...` link.
- **Accept:** the invitee opens the link in a browser, signs in with the invited
  email, and clicks Accept. The page writes the `member` row only when the
  invitation is pending, unexpired, and its email matches the signed-in
  account's email.
- **Switch:** no tool changes the company a token speaks for.
  `list_my_companies` shows all memberships and tells the user to reconnect and
  choose another company. A token claiming a company the user does not belong to
  is refused.
- **Remove:** `remove_member` is admin-only. It deletes the membership row and
  cancels any pending invitation for that email. The removed member's next
  request fails because membership is re-read every time.
- **Close:** deleting the organization cascades to members and the tenant row
  through the D1 foreign keys. The Neon business rows are removed by an operator
  migration/cleanup, not by a tool.

### Invitation limitation (important)

This server has no email provider and Better Auth's email/password sign-up does
not verify addresses. Acceptance therefore relies on **signing in with the
account whose email matches the invitation**, not on a clicked email token. If
an attacker can create an account with an unclaimed invited address before the
real invitee does, they could accept that invitation. For production, enable
Better Auth email verification (or an OIDC/SSO provider) and require
`emailVerified` before acceptance. The acceptance code already compares the
session email case-insensitively; the remaining work is proving ownership of
that email.

### Optional per-company SSO

Better Auth's SSO plugin would link a company's OIDC provider to its
organization. It was left out of this step because it needs a real identity
provider and callback URLs. The tenancy model supports it: SSO would resolve the
same `organizationId` claim and then the identical D1 membership re-check would
run. For someone in two companies, the token's chosen company still wins; the
SSO provider must send the organization claim, and the user reconnects to switch
companies.

## 8. Test results

Command: `npm test` (Vitest + Cloudflare Workers pool + real D1 migrations).

```
Test Files  4 passed (4)
Tests       43 passed (43)
```

The suite is in [`tests/tenancy/`](tests/tenancy/) and uses two companies:

- **Acme Shared Distributor** — `tier = 'shared'`, `HYPERDRIVE`.
- **Big Retail Enterprise** — `tier = 'enterprise'`, `HYPERDRIVE_ENTERPRISE`.

Attacks that must fail, and the result:

| Attack | Result |
| --- | --- |
| Company A guesses company B's order ID through the sales service | `null`; only A's own order is returned |
| Company A reads `order://<B order>` | resource error; B's customer and product names never appear |
| Company A reads a missing order URI | same error code as another company's real ID |
| Company A lists resources | only A's order URIs |
| A query with its `WHERE` clause removed | still sees only the session tenant's rows (RLS model in the suite; real RLS matrix in `db/verify-rls.ts`) |
| Company A passes B's customer ID or product ID to `list_orders` / `create_order` | no rows, or the same `Customer not found for this company.` reply |
| Company A reads or updates settings | only A's `org:<A>:settings`; B's cached value stays `CAD` |
| Company A tries to use a token claiming company B | resolution returns `null` |
| A removed member calls again | resolution returns `null` |
| A demoted admin calls an admin action | role is re-read as `member`; tools return `403` |
| A non-admin invites, removes or lists members | `403` from the directory service |
| A tool schema asks for a company or user ID | suite fails if any forbidden property appears |
| The tenant router receives a mismatched tier/binding | throws; an enterprise tenant never falls back to `HYPERDRIVE` |

Static checks also pass:

- `npm run db:check-queries` — 23 business SQL statements, every one scoped by
  `org_id`; no inline business SQL outside `src/sales-queries.ts`.
- `npm run typecheck` — TypeScript clean.
- `npx wrangler deploy --dry-run` — bundle builds (real deploy needs real IDs).

The real Postgres RLS data matrix is `db/verify-rls.ts`:

```powershell
$env:ALLOW_DB_WRITES='1'
npm run db:verify
npm run db:verify:self-test
npm run db:verify:enterprise
npm run db:verify:enterprise:self-test
Remove-Item Env:ALLOW_DB_WRITES
```

It writes temporary rows under `rls-matrix-*` org IDs and cleans them up. It
proves the database boundary (`FORCE RLS`, `WITH CHECK`, no `TRUNCATE`,
transaction-local tenant setting); the Vitest suite proves the application
routing and context boundary.

Result on the real development Neon branches, shared and enterprise: all four
commands ended with `All RLS checks passed.` That covers the connector role's
privileges, forced RLS on every table with an `org_id`, cross-tenant
reads/updates/deletes, cross-tenant inserts, a missing `WHERE`, the planted-bug
self-test, fail-closed behaviour with no tenant set, and the transaction-local
`app.tenant_id`.

## 9. What remains manual

1. Sign up twice on the deployed Worker (two email addresses, two companies).
   Move the enterprise company to the dedicated database with the
   `setTenantTier()` SQL in `NOTES.md`, then seed sample orders for both
   companies.
2. Connect the deployed `/mcp` endpoint from Claude and ChatGPT, walk through the
   prompts in `NOTES.md`, and capture `claude.png` and `chatgpt.png`.
3. Review the diff, commit and push, tag `step-07-done`, and submit the bootcamp
   form.

Everything else is done in this workspace: the shared and enterprise Neon
databases are migrated, both connector passwords are set, the shared and
enterprise RLS matrices pass, D1, KV and both Hyperdrive configs exist, the real
IDs are in `wrangler.jsonc`, and the Worker is deployed.

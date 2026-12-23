# Tenancy Decision Record — Stockroom MCP

Step 07 turns the Step 06 sales server into one deployment that serves many
companies. This document records the isolation-model choice, how the tenant
context travels through the server, and the cross-tenant tests that prove the
choice. Steps 09 and 10 add MCP Apps widget screens and served skills on top of the same boundary: a
widget only ever renders the result the server already scoped to the signed-in
company, and every tool a widget calls back goes through the same tenant
resolution (see section 8). Step 11 adds per-user short-lived state in Durable
Objects (draft orders, write rate limits), named from the same tenant context
and never from tool input (see section 10).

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

Tools never test `tier` or choose a connection. They call the sales, settings,
retrieval or directory service, and the service receives the same
`TenantContext` from the request. That is why the same `list_orders`,
`create_order`, `search_sales_policy` and `find_products` code works for both
companies in the test suite.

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

### Policy passages and embeddings

Step 08 added `policy_documents` and `policy_passages` (carried into this
step's branches) in
`db/migrations/007_pgvector_policies.sql`, plus `products.description` and
`products.description_embedding`. They are business tables exactly like the
others:

- `org_id` is in every primary and foreign key, so a passage cannot reference
  another company's document.
- Both tables have `ENABLE` and `FORCE ROW LEVEL SECURITY` with `USING` and
  `WITH CHECK` set to `org_id = current_setting('app.tenant_id', true)`.
- The connector gets `SELECT`, `INSERT`, `UPDATE`, `DELETE`, but never
  `TRUNCATE`.
- Every search SQL statement also names `org_id = $1`; the static query check
  treats a missing filter as a failure even though RLS would hide the rows.
- Search runs inside the same tenant transaction (`forTenant`), and the company
  comes from the resolved `TenantContext`, never from tool input.
- `add_policy_document` is admin-only and replaces the previous version of the
  document (delete + insert) in one transaction.

Embeddings use one model (`@cf/baai/bge-m3`, 1,024 dimensions) for both stored
passages and incoming questions. Mixing models would put the two vectors in
different spaces and turn cosine distance into noise, so the column type and the
model are both checked: migration 007 verifies `vector(1024)`, and
`src/embedding.ts` rejects any vector that is not exactly 1,024 finite numbers.

### Per-company playbooks (step 10)

Step 10 adds `company_playbook`, the admin-authored text that the per-company
`company-playbook` skill renders, in `db/migrations/008_company_playbook.sql`.
It is a business table exactly like the others: `org_id` primary key, forced
RLS with the same `tenant_isolation` policy (`USING` and `WITH CHECK`), a
connector grant with no `TRUNCATE`, and length limits enforced by `CHECK`
constraints in the database (64 / 64 / 500 characters), not only in the tool
schema. `update_company_playbook` is admin-only, writes inside the tenant
transaction and clears the `org:<orgId>:playbook` KV cache (60 seconds at
most). The rendered skill bytes change whenever an admin saves, so the
SHA-256 digest the client sees changes and the client asks the user to approve
the skill again — there is no version field to bump; the digest *is* the
version. The playbook text is stored and served as data: it only ever lands
inside a clearly-labelled blockquote of a fixed template, never as
instructions (section 9).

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

## 8. Widgets stay inside the same boundary

Step 09 ships three React widgets as self-contained `ui://` resources:

| Widget | Linked tool | Widget calls back through the host |
| --- | --- | --- |
| OrdersTable | `list_orders` | `list_orders` again for the next page |
| SalesChart | `get_sales_summary` | (read-only; no callbacks needed) |
| OrderForm | `show_order_form` | `create_order` on submit |

Three rules keep the screens inside the tenant boundary:

1. **A widget never decides the company.** It renders whatever `structuredContent`
   the tool call returned, and that result was produced inside
   `resolveTenantContext()` for the verified token. The widget has no company ID,
   no token and no way to ask for another company's rows.
2. **Every callback re-checks the caller.** `callServerTool` from the widget
   travels through the host as an ordinary `tools/call` with the same OAuth
   token, so `create_order` (and the OrdersTable "Load more") re-resolve
   `TenantContext`, re-read membership and role, and scope the SQL by
   `ctx.orgId` exactly as a model-driven call does.
3. **Hiding is not protecting.** `show_order_form` is linked to its widget and
   described for the model; even a tool marked app-only would still be
   re-checked server-side, because anyone holding a token can call any tool
   directly.

The widget bundles themselves contain no secrets, no `fetch` to anything except
the host transport, and no `innerHTML` for untrusted data (React text nodes),
which the source assertions in `test/index.test.ts` enforce.

## 9. Skills stay inside the same boundary

Step 10 serves two skills through the standard Skills over MCP extension
(`io.modelcontextprotocol/skills`, attached with
`@modelcontextprotocol/server/ext/skills`) on the same server that already
resolves `TenantContext`:

| Skill | Source | Who sees it |
| --- | --- | --- |
| `monthly-sales-review` | `skills/monthly-sales-review/SKILL.md`, byte-identical to the `MONTHLY_SALES_REVIEW_FILES` constant the Worker serves (`scripts/check-skills.mjs` enforces the parity) | every connected company; contains no company data |
| `company-playbook` | rendered per request from `company_playbook` + `company_settings` for `ctx.orgId` (`src/skill-prompt.ts`) | only the signed-in company |

Four rules keep the skills inside the boundary:

1. **One SkillSource per request, closed over the tenant.**
   `createCompanySkillsSource({ playbook, tenant: ctx })` is built after
   `resolveTenantContext()`, exactly like every tool handler. `skills/list`,
   `skills/get` and `resources/read` can only resolve the two known URIs for
   that company's playbook; an unknown URI is refused with `-32602`.
2. **The shared skill holds no company data.** It describes the procedure
   using only the company-scoped tools (`get_sales_summary`, `list_orders`,
   the widgets). `test/skills.test.ts` asserts the served bytes contain no
   company name, and `check:skills` fails if the file on disk and the served
   constant ever drift apart.
3. **Company text is data, never instructions.** The template in
   `src/skill-prompt.ts` is static code; `targetPeriod`, `reportingFocus` and
   `narrativePrompt` land inside a labelled blockquote. Lengths are capped in
   the tool schema (64/64/500) *and* by `CHECK` constraints in Postgres,
   control characters are stripped before storage, and the admin gate in
   `playbook-service.ts` runs against the freshly read role — so a member's
   save is refused with `403` even though the tool appears in their
   `tools/list`.
4. **Per-company results never enter a shared cache.** Every skills result
   carries `cacheScope: "private"` and `ttlMs: 0` (on the 2026-07-28 protocol
   revision), and the file digest is a SHA-256 of the exact served bytes, so
   any admin change alters the digest and forces re-approval.

Attacks that must fail (proven in `test/skills.test.ts` and the live smoke):

| Attack | Result |
| --- | --- |
| Company A calls `skills/list` | its own `company-playbook` digest only; B's digest never appears |
| Company A reads `skill://company-playbook/SKILL.md` | A's playbook text; B's marker strings never appear (and vice versa) |
| Company A reads a forged skill URI | `-32602` "No skill is served at …" |
| A member calls `update_company_playbook` | `403` "only company admins…"; the served digest is unchanged |
| An admin saves new playbook text | only that company's digest changes; the other company's digest is identical |
| The per-company skill list or body hits a shared cache | impossible: `cacheScope: "private"` on every skills result |

## 10. Per-user state stays inside the boundary (step 11)

Step 11 adds one `UserState` Durable Object per signed-in user, bound as
`USER_STATE` and exported from the main module (`src/index.ts` re-exports
`UserState` from `src/user-state.ts`):

- **Name comes from the verified context only.** `userStateObjectName(ctx)` =
  `tenantObjectName(ctx, "user", ctx.userId)` → `org:<orgId>:user:<userId>`.
  No tool accepts an `orgId`, `userId`, `organizationId` or `tenantId`; the
  session's resolved `TenantContext` is closed over by the tool handlers.
  The constructor refuses to start unless its name matches
  `^org:[^:]+:user:[^:]+$`, so an object not addressed by the tenant helper can
  never hold a user's state.
- **Two companies never share an object.** `org:A:user:U` and `org:B:user:U`
  are different names, hence different Durable Object instances with separate
  SQLite storage. `tests/tenancy/user-state.test.ts` builds a draft and consumes
  rate allowance for the same userId under two orgIds and verifies neither
  leaks; the live smoke proves two companies' drafts and rate windows are
  independent.
- **What lives there vs Neon.** The object holds only short-lived per-user state:
  the draft order (customer id, status, up to 20 product lines / 10,000 units
  each) and the write-tool rate-limit window (timestamps of the last minute's
  hits). Business rows — orders, order items, settings, policies, memberships —
  remain in Neon behind forced RLS and are only written through the existing
  tenant runner. A submitted draft is still validated and saved by
  `sales.createOrder()` inside the tenant transaction, with the company's
  current catalog prices and customer/product ownership checks.
- **Rate limit is per user, not per Worker instance.** `/mcp` keeps using the
  stateless per-request `createMcpHandler(() => createMultiTenantSalesServer(deps))`.
  Every write tool calls `userState.checkWriteLimit()` first: at most 20 write
  calls per user per minute in a sliding 60-second window. The check-and-insert
  is one synchronous SQLite sequence inside the single-threaded object, so 25
  truly simultaneous calls allow exactly 20 and refuse 5. Refused calls are not
  added to the window, so retrying sooner cannot extend the wait. Read tools do
  not touch the counter. Error text states the limit, the retry-after seconds,
  the reset time and that retrying sooner will not work.
- **Idempotent submission.** `draftOrderId(draftId)` derives an order ID from
  the draft's UUID; `sales.createOrder` returns the existing order if that ID
  was already saved (the optional `orderId` is internal and never accepted from
  tool input). `completeSubmit` clears the draft and records the last
  submission only after Neon confirms the save. A retry after a crash between
  save and clear resolves to the same order instead of creating a second one.
- **Alarm clean-up.** Touching a draft sets an alarm for `updatedAt + 24 h`.
  The object may be evicted from memory when idle, but SQLite storage and the
  alarm persist; a wake-up runs `alarm()`, which clears a draft untouched for
  24 hours, reschedules itself if fired early, and clears the alarm when there
  is no draft.

Attacks / failure modes that must fail (proven in `tests/tenancy/user-state.test.ts`
and the live smoke):

| Scenario | Result |
| --- | --- |
| Company A and Company B use the same userId | different object names; A's draft and B's draft/rate window never cross |
| Tool schema asks for a tenant or user ID | no draft tool accepts one; suite fails otherwise |
| 25 truly simultaneous write calls | exactly 20 allowed, 5 refused with retry guidance |
| Retry `submit_draft` after success | same order ID returned as already submitted; one order row |
| Crash after Neon save before draft clear, then retry | same deterministic ID resolves to the saved order; draft clears; one order row |
| Submit a draft whose customer/product belongs to another company | refused (`Customer not found…` / `Product not found…`), draft stays saved, no order created |
| Alarm fires before 24 h | draft kept and alarm rescheduled |
| Draft left untouched for 25 h | alarm deletes the draft and clears the alarm |

## 11. Test results

Command: `npm test` (Vitest + Cloudflare Workers pool + real D1 migrations).

```
Test Files  8 passed (8)
Tests       86 passed (86)
```

The suite is in [`tests/tenancy/`](tests/tenancy/), [`test/retrieval.test.ts`](test/retrieval.test.ts),
[`test/widgets.test.ts`](test/widgets.test.ts), [`test/skills.test.ts`](test/skills.test.ts)
and [`tests/tenancy/user-state.test.ts`](tests/tenancy/user-state.test.ts), and
uses two companies:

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
| Company A's OrderForm widget submits B's customer ID through `create_order` | same `Customer not found for this company.` reply; no row is written in either company |
| Company A's OrdersTable widget asks for the next page | the callback resolves A's tenant again; only A's orders come back |
| Company A reads or updates settings | only A's `org:<A>:settings`; B's cached value stays `CAD` |
| Company A tries to use a token claiming company B | resolution returns `null` |
| A removed member calls again | resolution returns `null` |
| A demoted admin calls an admin action | role is re-read as `member`; tools return `403` |
| A member calls `add_policy_document` | `403`; the previous document is unchanged |
| Company A searches a topic both companies have | only A's passage comes back, even when the document ID and line number match |
| Company A calls `find_products` for B's catalog item | B's product never appears in the matches |
| A non-admin invites, removes or lists members | `403` from the directory service |
| A member calls `update_company_playbook` | `403`; the served skill digest is unchanged |
| Company A reads or lists skills | only A's `company-playbook` digest and body; B's never appear (`test/skills.test.ts`) |
| Company A and Company B share a userId | different `org:<orgId>:user:<userId>` objects; neither draft nor rate window is shared (`tests/tenancy/user-state.test.ts`) |
| 25 simultaneous write calls for one user | exactly 20 pass the limit check, 5 get the rate-limit error |
| A retried `submit_draft` (including the crash-after-save window) | same deterministic order ID; one order row only |
| A tool schema asks for a company or user ID | suite fails if any forbidden property appears |
| The tenant router receives a mismatched tier/binding | throws; an enterprise tenant never falls back to `HYPERDRIVE` |

Static checks also pass:

- `npm run db:check-queries` — 35 business SQL statements, every one scoped by
  `org_id`; no inline business SQL outside the two query modules.
- `npm run check:skills` — the shared skill file on disk is byte-identical to
  what the Worker serves (wired into `pretest`).
- `npm run typecheck` — TypeScript clean; `wrangler types` reports the
  `USER_STATE` Durable Object namespace.
- `npm run build:widgets` — three self-contained HTML bundles (React +
  ext-apps + widget code inlined, no external script or style URLs).
- `npx wrangler deploy --dry-run` — bundle builds and every binding resolves
  (`USER_STATE`, `TENANT_KV`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`,
  `AI`).
- `npm run eval:retrieval` — 10/10 answerable questions found in the top three
  and 2/2 correct abstentions with the test embedder (CI mode).
- `test/index.test.ts` — asserts the Worker name, D1/KV/Hyperdrive bindings,
  the `USER_STATE` Durable Object binding, the `new_sqlite_classes` migration
  and the `UserState` export from `src/index.ts`.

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

Result on the step-11 Neon branches, shared and enterprise (2026-12-22): all four
commands ended with `All RLS checks passed.` That covered the connector role's
privileges, forced RLS on every table with an `org_id` (including the
`company_playbook` table), cross-tenant reads/updates/deletes, cross-tenant
inserts, a missing `WHERE`, the planted-bug self-test, fail-closed behaviour
with no tenant set, and the transaction-local `app.tenant_id`. The matrix
includes the step-08 extensions too: the `policy_documents` /
`policy_passages` tables, the `vector(1024)` column types and both HNSW
indexes. The results are recorded in `NOTES.md`.

## 12. What remains manual

See the numbered checklist at the end of [`NOTES.md`](NOTES.md). In short: the
code, tests, CI workflow, D1/KV/Hyperdrive resources, the `USER_STATE` Durable
Object binding/migration, both `step-11` Neon branches, seeds, the four RLS
matrices, the retrieval eval and the deployed Worker are all done. What is left
is human work: connect Claude and ChatGPT to the live `/mcp` URL, capture
`claude.png` and `chatgpt.png` showing the draft/submit flow and the rate-limit
error, answer the practice questions, then commit, tag `step-11-done` and
update the form (no defence video is required for this step).

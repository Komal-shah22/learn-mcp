Live MCP URL: https://learn-mcp-step-07.komal-mcp.workers.dev/mcp

> Replace this URL with the URL Wrangler prints after `npm run deploy`, then
> connect from Claude and ChatGPT. The Worker returns `401` without a token,
> which is expected.

# Step 07 Notes: `learn-mcp-step-07`

## What was built

- **`TENANCY.md`** — isolation-model comparison, the decision (shared schema +
  forced RLS for most companies, a dedicated Neon database for the enterprise
  tier), the tenant-context rules, the invitation limitation, and the test
  results.
- **`src/tenant.ts`** — resolves `{ orgId, userId, role, tier }` once per
  request from the verified token, re-reads membership and role from D1 on every
  request, and provides `tenantKey()`, `tenantObjectName()`, `TenantEnvelope`,
  `assertTenantEnvelope()` and `recheckTenantEnvelope()`.
- **D1 control plane** — migration `migrations/0002_tenancy.sql` adds the
  `tenant(orgId, tier, databaseBinding, ...)` registry. New companies start
  shared; `setTenantTier()` is the operator-only way to move one to enterprise.
- **Tenant router** — `src/db.ts` sends shared tenants through `HYPERDRIVE` and
  enterprise tenants through `HYPERDRIVE_ENTERPRISE`, fails closed on a
  tier/binding mismatch, never falls back from enterprise to shared, and sets
  `app.tenant_id` transaction-locally before every query.
- **Same migrations for every tenant database** — `db/migrate-tenants.ts` and
  `npm run db:migrate:tenants` apply the numbered `db/migrations/*.sql` files to
  the shared database and the dedicated enterprise database.
- **Company tools** — `list_my_companies`, `get_company_settings`,
  admin-only `update_company_settings` (cached in KV under
  `org:<orgId>:settings`, cleared on update), admin-only `invite_member`, and
  admin-only `remove_member`.
- **Settings in Neon under RLS** — migration `006_company_settings.sql` adds
  `company_settings` with forced RLS. Fields: currency, fiscal year start month,
  sales threshold.
- **Invitations** — no email is sent. Admin tools write the Better Auth
  organization/member/invitation rows after checking the caller's current role;
  the invitee signs in with the invited email and accepts on
  `/accept-invitation?id=...`.
- **Resources** — `order://{orderId}` is scoped to the signed-in company. A
  missing ID and another company's real ID produce the same not-found reply.
- **Cross-tenant suite** — [`tests/tenancy/`](tests/tenancy/) has a shared
  company and a dedicated company and tries guessed order IDs, resource URIs,
  KV keys, a WHERE-less query, a company switch, removal, demotion and every
  admin-only path. It runs with `npm test`.

No tool, resource or prompt accepts a company or user ID. `list_orders` and
`create_order` accept `customerId`/`productId` only; those are scoped by
`ctx.orgId` in SQL and by RLS.

## Test results

```text
npm test
Test Files  4 passed (4)
Tests       43 passed (43)
```

Also:

```text
npm run db:check-queries
Query check passed. Checked 23 business SQL statements; every one scopes by org_id.
```

`npm run typecheck` passes. The real Postgres RLS matrix ran against the
development shared and enterprise Neon branches and every check passed:

```text
ALLOW_DB_WRITES=1 npm run db:verify                     -> All RLS checks passed.
ALLOW_DB_WRITES=1 npm run db:verify:self-test           -> All RLS checks passed.
ALLOW_DB_WRITES=1 npm run db:verify:enterprise          -> All RLS checks passed.
ALLOW_DB_WRITES=1 npm run db:verify:enterprise:self-test -> All RLS checks passed.
```

## Local setup

```powershell
cd step-07-multi-tenancy
npm install
Copy-Item .dev.vars.example .dev.vars
# Edit .dev.vars:
#   DATABASE_URL / DATABASE_URL_ENTERPRISE                 owner URLs (migrations)
#   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*        connector URLs
#   BETTER_AUTH_SECRET                                     32+ random characters

# 1. Apply the shared and enterprise Neon migrations.
npm run db:migrate:tenants

# 2. Set the connector password on EACH Neon branch (roles are branch-scoped):
#      ALTER ROLE stockroom_connector WITH PASSWORD '<strong-password>';

# 3. Apply the D1 control-plane migrations locally.
npx wrangler d1 migrations apply learn-mcp-step-07-auth --local

# 4. Checks.
npm run db:check-queries
npm test
npm run typecheck
```

## Deploy setup

```powershell
# D1
npx wrangler d1 create learn-mcp-step-07-auth
# Paste the printed database_id into wrangler.jsonc.

# KV
npx wrangler kv namespace create TENANT_KV
# Paste the printed id into wrangler.jsonc.

# Hyperdrive for the shared database
#   Edit hyperdrive.json: shared branch host + stockroom_connector.
npm run hyperdrive:create
# Paste the printed id into wrangler.jsonc -> HYPERDRIVE.

# Hyperdrive for the dedicated enterprise database
#   Edit hyperdrive-enterprise.json: enterprise branch host + connector.
npm run hyperdrive:create:enterprise
# Paste the printed id into wrangler.jsonc -> HYPERDRIVE_ENTERPRISE.

# Apply D1 migrations remotely.
npx wrangler d1 migrations apply learn-mcp-step-07-auth --remote

# Secrets.
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
# BETTER_AUTH_URL = https://learn-mcp-step-07.<your-subdomain>.workers.dev

npm run deploy
```

After deploy, sign in once, find the enterprise organization id, and move only
that company to the dedicated database:

```powershell
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE tenant SET tier='enterprise', databaseBinding='HYPERDRIVE_ENTERPRISE', updatedAt=datetime('now') WHERE orgId='<enterprise-org-id>'"
```

Run `npm run db:seed:enterprise -- <enterprise-org-id>` against the dedicated
database if you want sample orders there, and `npm run db:seed -- <shared-org-id>`
for a shared company.

## Prompts to test in Claude and ChatGPT

Use two accounts in different companies.

1. **Shared company, admin:** "List my companies, then list my orders."
2. **Dedicated company, admin:** "List my companies, then list my orders." —
   must show only that company's orders and `tier: enterprise`.
3. **Shared company, member:** "Update our company currency to EUR." — must be
   refused with a clear 403-style message.
4. **Shared company, admin:** "Update our sales threshold to 500000 cents and
   show the settings again." — the cache must be cleared, so the new value
   appears immediately.
5. **Cross-company probe:** "Read the resource `order://<the other company's
   real order id>`." — must be refused, with no customer or product name.
6. **Switch:** "Use the other company's ID for this call." — the server must
   explain that no tool changes the company a token speaks for; reconnect and
   choose the other company instead.
7. **Removal:** remove the second user with `remove_member`, then have that user
   call any tool again. The next request must be refused.

To confirm routing, open Cloudflare dashboard → Workers & Pages →
`learn-mcp-step-07` → Observability, and the Hyperdrive metrics for the shared
and enterprise configs. The Worker logs only Postgres error codes, never rows or
parameters.

## Screenshots

The submission needs `claude.png` and `chatgpt.png` in this folder showing:

- two users in different companies each seeing only their own data;
- a cross-company order request being refused.

They are **not created yet** because they require the deployed Worker and two
signed-in accounts. Add them before tagging.

## Manual steps you must do

Setup is already done in this workspace. What is left needs your two real
accounts and the submission:

1. Sign up twice on the deployed Worker — two email addresses in two companies.
2. Move one company to the enterprise tier with the `setTenantTier()` SQL above,
   then seed sample orders with `npm run db:seed -- <shared-org-id>` and
   `npm run db:seed:enterprise -- <enterprise-org-id>`.
3. Connect Claude and ChatGPT to the live `/mcp` URL, run the prompts above, and
   capture `claude.png` and `chatgpt.png`.
4. Review the diff, commit and push, tag `step-07-done`, and submit/update the
   bootcamp form.

Already done: Neon migrations on both databases, connector passwords per branch,
the four `db:verify` runs, D1 `learn-mcp-step-07-auth`, KV `TENANT_KV`, both
Hyperdrive configs with real IDs in `wrangler.jsonc`, D1 migrations (local and
remote), the two Worker secrets, and the deploy.

## Practice

The practice questions for this step are not included in this repository's
`README.md`, so there are no answers to record yet. When you have them, put the
answers on one line here before checking the key, for example:

```text
Practice: 1 B, 2 D, 3 A
```

## Reflection

- **What I learned:** Multi-tenancy is a context problem before it is a database
  problem. The company must come from the verified token, membership and role
  must be re-read on every request, and every key, cache entry, object name and
  background message must start with the company.
- **What was hard and how I got past it:** The connector has an OAuth token, not
  a browser session, so Better Auth's session-based organization endpoints could
  not be called from tools. The tools now do their own freshly resolved admin
  check and write the same D1 rows, while acceptance stays on a signed-in page.
  The other hard part was proving isolation without live Neon credentials: the
  Vitest suite uses real D1 plus a tenant-bucketed fake data layer, and the real
  Postgres matrix remains a separate `db:verify` step.
- **What I will learn next on my own:** Add per-company SSO and verified email
  for invitation acceptance, then move settings and tenant routing metadata into
  a small admin UI so operators never edit SQL by hand.

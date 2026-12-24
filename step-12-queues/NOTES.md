https://learn-mcp-step-12.komal-mcp.workers.dev/mcp

# Step 12 Notes: Background Work with Queues

Live `/mcp` URL: **https://learn-mcp-step-12.komal-mcp.workers.dev/mcp** — deployed
and verified on 2026-12-23 (unauthenticated `/mcp` answers `401` with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`).

Stockroom's step-11 server now imports orders in the background with
**Cloudflare Queues**. `bulk_import_orders` accepts CSV text, checks the header
and size limits, records an import in Neon and puts batches of up to 50 rows on
`learn-mcp-step-12-order-imports`, then answers immediately with an import ID.
The same Worker's `queue()` consumer validates each row, re-checks the tenant
envelope and the user's current role in D1, writes valid orders through the same
tenant router and forced RLS as every other tool, records failed rows with
reasons, and reports progress through `get_import_status`. Messages that keep
failing go to `learn-mcp-step-12-order-imports-dlq`, whose consumer marks their
pending rows failed so the import can still finish. `/mcp` stays stateless.

## What shipped

- **`src/import-service.ts`** — shared constants and import logic:
  - Limits: **128 KB** CSV (131,072 bytes), **1,000** data rows, batches of
    **50** (at most 20 batches), quantity 1–1,000,000, status
    `paid|pending|cancelled`, exact header
    `customer_id,product_id,quantity,order_date,status`.
  - `parseCsvRows()` — RFC 4180-style reader: quoted fields, `""` escapes,
    CRLF/LF/CR, BOM ignored, fully blank rows skipped, unterminated quote
    rejected.
  - `parseImportCsv()` — producer-side checks (size, exact header, at least one
    and at most 1,000 data rows). Bad values inside rows are left for the
    consumer so they show up as failed rows with reasons instead of rejecting
    the whole file.
  - `validateImportRow()` — consumer-side per-row validation (column count,
    non-empty IDs up to 64 chars, whole-number quantity, real calendar date,
    status).
  - `buildImportMessages()` — splits rows into batches of 50, numbers rows
    continuously from 1, and wraps every message in the tenant envelope
    `{ orgId, userId, requestId }` from step 7 (`requestId` is the import ID).
  - `importOrderId(importId, rowNo)` → `IMP-<compact importId>-R<rowNo>` — the
    deterministic order ID that makes retried or duplicate deliveries safe.
  - `importStatusText()` — the bounded text report for `get_import_status`:
    first 10 failed rows with reasons, then a top-10 failure-reason summary
    with counts when more failed rows exist.
  - `createPostgresImportService(runner)` — all import SQL through the tenant
    runner (`imports`, `import_rows`).
- **`src/imports-queries.ts`** — the 14 import SQL statements. Every one scopes
  by `org_id = $1` (or includes `org_id` in the insert), so the static query
  check can prove it; RLS is still forced on both tables.
- **`src/order-imports.ts`** — the queue consumer:
  - `parseImportMessage()` shape-checks the envelope, import ID, batch number
    (1–20), rows (1–50) and fields (strings up to 4,096 chars); anything
    untrustworthy is logged and acked without writing.
  - `processOrderImportMessage()` — routing lookup (`resolveTenantRouting`),
    verifies the import exists under the envelope's company and
    `created_by === envelope.userId`, then re-checks membership and role with
    `recheckTenantEnvelope()` + `isAdminRole()` **before any write**. If the
    user is gone or demoted, it refuses the import and marks every pending row
    failed; no order is written. Later batches see `status = 'refused'` and
    fail their own pending rows with the same reason.
  - Rows already `done`/`failed` are skipped. Valid rows are inserted with
    `sales.createOrder(actor, { orderId: importOrderId(importId, rowNo), … })`
    inside the tenant transaction (current catalog prices, company customer and
    product checks). Invalid rows, missing customers/products and Postgres
    SQLSTATE class 22/23 errors are marked failed with safe reasons and the
    batch continues.
  - Transient/infrastructure errors (connection failures, deadlocks,
    serialization failures, timeouts, resource limits, unexpected errors) throw,
    and `handleOrderImportsBatch()` calls
    `message.retry({ delaySeconds: 20 })`; deterministic IDs and row status
    make the retry idempotent.
  - `processDlqImportMessage()` — the dead-letter consumer. It never writes
    orders: it re-checks the envelope/authority, marks the message's pending
    rows failed with `IMPORT_DLQ_REASON` (or the existing refusal reason), and
    finalizes the import.
  - `handleQueueBatch()` — dispatches by `batch.queue`; an unknown queue retries
    instead of dropping.
- **`src/index.ts`** — two new tools (server now advertises **20 tools**) and
  the Worker's `queue()` export:
  - `bulk_import_orders` (`readOnlyHint: false, destructiveHint: false,
    idempotentHint: false, openWorldHint: false`) — admin-only (`Forbidden
    (403)` for a member), enforces the per-user write rate limit first, then
    validates the CSV, inserts the `imports` + `import_rows` rows as `pending`
    in one tenant transaction, sends all batch messages with
    `ORDER_IMPORTS.sendBatch()`, and returns the import ID immediately. If
    `sendBatch()` fails, it marks the import `refused` with a clear reason and
    returns an error, so nothing is left silently pending.
  - `get_import_status` (`readOnlyHint: true, destructiveHint: false,
    idempotentHint: true, openWorldHint: false`) — read-only, no admin
    requirement, scoped to `org_id = ctx.orgId AND created_by = ctx.userId`.
    Returns status (`processing`, `completed`, `refused`), refusal reason,
    `finished`, rows total/done/failed/pending, first 10 failed rows with
    reasons, and a top-reason summary when there are more than 10 failures.
- **`db/migrations/009_order_imports.sql`** — `imports` and `import_rows`
  tables: `org_id` in every primary key, composite foreign key
  `(org_id, import_id)`, `CHECK` constraints (row counts, status values,
  refused/failed must have a reason, done must have an order ID), indexes
  `imports_org_creator_idx` and `import_rows_org_import_status_idx`, connector
  `SELECT/INSERT/UPDATE/DELETE` with `TRUNCATE` revoked, **`ENABLE` + `FORCE`
  ROW LEVEL SECURITY** with `USING`/`WITH CHECK` on
  `current_setting('app.tenant_id', true)`, and a fail-loud block asserting the
  policy and no-`TRUNCATE` rules. Applied on both step-12 Neon branches.
- **`wrangler.jsonc`** — queue bindings/consumers (see the table below), plus
  the step-12 D1, KV, Durable Object, AI and Hyperdrive bindings.
- **`src/tenant.ts`** — added `resolveTenantRouting()` (where a company's data
  lives, without checking membership) used only by the consumer to find the
  right database for reading the import and recording a refusal; every order
  write still runs only after `recheckTenantEnvelope()` confirms a current
  admin.
- **`src/sales-queries.ts` / `src/sales-service.ts`** — order creation already
  accepted an internal idempotency `orderId` from step 11; the consumer reuses
  it with the per-row deterministic ID. No new tool input was added.
- **Tests**:
  - `tests/tenancy/imports.test.ts` — **30 new tests** in seven groups: CSV
    parsing/validation, message building and deterministic IDs, both tools
    (annotations, admin gate, size/header limits, rate-limit counting, queue
    failure handling, status scoping and failure summaries), queue consumer
    (valid + failed rows, duplicate delivery, crash-after-save retry, transient
    retry, permanent-vs-retryable classification), runtime authority re-check
    (member removed mid-import, admin demoted mid-import, forged/cross-tenant
    envelopes, cross-company customer/product), DLQ consumer, and a D1 tenant
    re-check integration test.
  - `test/fakes.ts` — `FakeImportStore` and `FakeQueueProducer`.
  - `test/index.test.ts` — extended for migration 009 RLS assertions, queue
    producer/consumer and DLQ config, the `queue()` export, both new tools'
    schemas/annotations and the new import SQL checks (45+ static assertions).
  - `tests/tenancy/isolation.test.ts` — tool list includes both new tools and
    still asserts no tenant-ID input.
  - `db/verify-rls.ts`, `db/query-check.ts`, `db/check-queries.ts` — cover
    `imports`/`import_rows` in the real Postgres RLS matrix, the query scan and
    the import SQL checks.
- **`.github/workflows/step-12-queues.yml`** — CI for this folder: install,
  build widgets, check skills, check queries, `npm test`, retrieval eval.
- **`worker-configuration.d.ts`** regenerated with `npx wrangler types`
  (`ORDER_IMPORTS` producer queue and both consumers are typed).

### Queue configuration

| Setting | Value |
| --- | --- |
| Producer binding | `ORDER_IMPORTS` → `learn-mcp-step-12-order-imports` |
| Main consumer | `learn-mcp-step-12-order-imports`: `max_batch_size: 5`, `max_batch_timeout: 10`, `max_retries: 5`, `retry_delay: 20`, `dead_letter_queue: learn-mcp-step-12-order-imports-dlq`, `max_concurrency: 1` |
| DLQ consumer | `learn-mcp-step-12-order-imports-dlq`: `max_batch_size: 5`, `max_batch_timeout: 10`, `max_retries: 5`, `retry_delay: 20`, `max_concurrency: 1` (no second DLQ) |

`max_concurrency: 1` means a later batch is not processed in parallel with an
earlier one, so once a batch refuses an import for lost authority, the next
batch reliably sees `status = 'refused'` and fails its rows with the same
reason. Each invocation handles at most 5 messages × 50 rows, keeping retries
bounded. The consumer uses `message.retry({ delaySeconds: 20 })` for transient
errors; repeated failures exhaust the 5 retries and Cloudflare moves the
message to the DLQ, whose consumer marks its pending rows failed with
`IMPORT_DLQ_REASON` and finalizes the import.

### Looking ahead: MCP File Uploads

In this step the CSV travels as text inside the `bulk_import_orders` tool call,
so it passes through the model's context and has to stay small (128 KB / 1,000
rows). MCP's [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads)
is an experimental draft (November 2026) where the server gives the client an
upload target — typically a pre-signed URL — and the client uploads the file
directly over HTTPS, so the bytes never pass through the model.

Once clients support it, `bulk_import_orders` would change like this:

- The server keeps an `upload_order_import` (or similar) tool that returns an
  `input_required` upload request with a **pre-signed R2 PUT URL** (or multipart
  upload) for an object key built only by the tenant helper, e.g.
  `tenantKey(ctx, "imports", importId, "orders.csv")` →
  `org:<orgId>:imports/<importId>/orders.csv`. The R2 bucket binding lives in the
  same Worker; the URL is short-lived and signed for exactly that key and company.
- The client uploads the CSV straight to R2. Then it calls `bulk_import_orders`
  with the upload reference (object key / file ID) **instead of inline `csv`
  text**; the server verifies the key starts with the caller's
  `org:<orgId>:` import prefix, checks the object's size and content type, reads
  the CSV from R2 inside the Worker, and applies the same header checks, 1,000-row
  limit, 50-row batching, `imports`/`import_rows` records and queue messages.
- Everything downstream (tenant envelope, consumer authority re-check,
  deterministic order IDs, failed rows with reasons, DLQ) stays the same. The
  model only sees an import ID and a small status report, which is the point:
  a large CSV never enters its context. The current 128 KB limit and inline
  `{ csv }` schema remain the fallback until clients and the spec support the
  extension.

### Stack note (README vs this repo)

The README's outline is written against the current Cloudflare Queues docs
(`wrangler queues create`, a producer binding and a consumer entry with
`max_batch_size`, `max_retries`, `retry_delay` and `dead_letter_queue`). This
repository uses **`wrangler.jsonc` + wrangler 4.172.1**, so the same settings
live in `queues.producers` / `queues.consumers`, and the consumer is the
standard `queue(batch, env)` export on the default Worker object next to
`fetch()`. The Worker is deployed to `learn-mcp-step-12`.

`compatibility_date` is `2026-12-21` with
`compatibility_flags: ["nodejs_compat"]` explicit. Node.js compatibility is on
by default from 2026-08-04, but while the flag was omitted both step-11 and
step-12 returned intermittent `503` / `exceededCpu` on Better Auth's
`sign-in/email` (scrypt via `node:crypto`) on the free plan; adding the explicit
flag and redeploying made sign-in 10/10 reliable on both Workers.

## Cloudflare resources created for this step

- Worker: `learn-mcp-step-12` → **https://learn-mcp-step-12.komal-mcp.workers.dev**
  (current version `719d5088-10aa-4865-82e0-35a7e325e584`)
- D1: `learn-mcp-step-12-auth` = `514ed2fd-9064-42d7-99df-10ed3570c906`
  (migrations `0001_better_auth.sql` and `0002_tenancy.sql` applied remotely;
  queues need no D1 migration)
- KV: `learn-mcp-step-12-tenant-kv` = `a9808e3ffb2a4be59dfca63e3542af51`
  (binding `TENANT_KV`)
- Queue: `learn-mcp-step-12-order-imports` = `ff99662e06114869a34a7af34470ef6e`
  (1 producer + 1 consumer, consumer = `learn-mcp-step-12`)
- Dead-letter queue: `learn-mcp-step-12-order-imports-dlq` =
  `3fcb3fe171fc49e8bfd0ebd62b5f0e42` (consumer = `learn-mcp-step-12`)
- Durable Object: binding `USER_STATE`, class `UserState`, SQLite storage,
  migration tag `v1` (carried from step 11)
- Hyperdrive shared: `learn-mcp-step-12-db` = `464a1bbc6b0046f6ad4619984d2f9742`
- Hyperdrive enterprise: `learn-mcp-step-12-enterprise-db` =
  `10edfc4c93ea4f2c9f01a7fb80c421c9` (query caching disabled on both)
- Workers AI binding: `AI`
- Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-12.komal-mcp.workers.dev`)

### Account-limit notes

- **Hyperdrive configs:** no further deletions were needed for step 12. The
  account now has 8 configs (steps 09, 10, 11 and 12, shared + enterprise);
  five old step-06/07/08 configs had already been deleted with the user's
  approval to make room for step 11, and steps 09/10 configs were not touched.
- **Neon branches:** both step-12 branches were created in the second project
  **`learn-mcp-part2`** (`steep-pine-70208712`, `aws-ap-southeast-1`) because
  the original `learn-mcp` project had reached its branch limit in step 11.
  The `learn-mcp` project and the step-11 branches were not modified.

## Neon branches for this step

Project `learn-mcp-part2` = `steep-pine-70208712`:

- shared `step-12` = `br-floral-cherry-bibk2fle` →
  `ep-green-cake-bicpzbzx.c-5.ap-southeast-1.aws.neon.tech`
- enterprise `step-12-enterprise` = `br-rough-moon-biiah8vc` →
  `ep-lingering-king-biwf1pzu.c-5.ap-southeast-1.aws.neon.tech`

Both branches ran migrations `001`–`009` via `npm run db:migrate:tenants`
(migration `009_order_imports.sql` adds `imports` and `import_rows`; the second
run reported it as already applied on both). The `stockroom_connector` password
was re-set on each new branch (roles and passwords are branch-scoped) and is
stored only in the git-ignored `.dev.vars`; both Hyperdrive configs point at
these hosts with caching disabled.

Step-12 company org IDs (created by sign-up on the deployed Worker; the second
company was moved to the enterprise tier in the `tenant` registry row):

- shared: `76e7cbfa-6fb5-4af2-a38a-0fb096f7416b` — "Komal Shared's Company",
  signed in as `komalfareed93@gmail.com`
- enterprise: `525d89a8-32b0-4f0f-bfb5-a549e155d714`, `tier = 'enterprise'`,
  `databaseBinding = 'HYPERDRIVE_ENTERPRISE'`, signed in as
  `programmerkomal22@gmail.com`

Both companies were seeded with the demo catalog/orders (`npm run db:seed` for
the shared org, `npm run db:seed:enterprise` for the enterprise org). The demo
account password is in the git-ignored `.dev.vars`.

## Verification runs (2026-12-23)

- `npm run typecheck` — clean (`wrangler types && tsc`, TypeScript 7 noEmit).
- `npm test` — **118/118 passed** across 9 test files (step 11 had 86 tests).
  New in `tests/tenancy/imports.test.ts` (30 tests):
  - CSV parser: quoted fields/escaped quotes/CRLF/BOM/blank lines; exact
    header, empty/no-data/oversize/1001-row rejection; 1000 rows accepted;
    per-row validation of IDs, quantity, real date and status;
  - message building: 120 rows → 3 messages of 50/50/20 with continuous row
    numbers and the same tenant envelope; deterministic `IMP-…-R…` order IDs;
    failure summary formatting stays bounded;
  - `bulk_import_orders`/`get_import_status`: exact annotations, only `csv` /
    `importId` inputs, no tenant-ID inputs; admin/owner accepted, member gets
    `403` before anything is created; bad header/empty/oversized/too-many rows
    record no import; counts toward the 20/min write limit; a failed
    `sendBatch` marks the import refused and returns an error; status is scoped
    to the importer and company and summarizes many failures; processing and
    refused imports report correctly;
  - consumer: writes valid rows through the tenant router, records failed rows
    with reasons and finishes; duplicate delivery within a batch writes no
    duplicates; crash-after-order-commit retry reuses the saved order; a
    transient failure retries the message and later succeeds with no
    duplicate; a transient failure while marking a row done also retries
    safely; Postgres class 22/23 errors are permanent for the row while
    connection/lock errors are retryable;
  - runtime authority: **user removed mid-import → remaining batches refused,
    import refused with the member reason, pending rows failed, no orders
    written**; **admin demoted to member mid-import → refused with the
    "no longer a company admin (current role: member)" reason**; forged or
    cross-tenant envelopes and malformed messages are ignored without
    writing; rows naming another company's customer/product fail as not found;
  - DLQ: marks pending rows failed with the DLQ reason and finalizes without
    writing orders; refuses the import if authority was lost before the DLQ
    message; ignores malformed messages and preserves an existing refusal
    reason; an unknown queue retries messages;
  - integration: the D1 tenant re-check resolves the same tenant as the tool
    and no cross-company orders are visible.
- `test/index.test.ts` — also asserts migration 009's RLS/TRUNCATE/policy
  blocks, the exact queue names, consumer settings (`max_batch_size: 5`,
  `max_batch_timeout: 10`, `max_retries: 5`, `retry_delay: 20`,
  `dead_letter_queue`, `max_concurrency: 1`), the exported `queue()` handler,
  the import SQL constants and that every import statement scopes by `org_id`.
- `npm run check:skills` — shared skill on disk matches what the server serves.
- `npm run db:check-queries` — **49** business SQL statements (35 from step 11
  + 14 for imports), every one scoped by `org_id`; no inline business SQL
  outside `*_queries.ts`.
- `npm run eval:retrieval` — 10/10 found in the top three, 2/2 correct
  abstentions (test embedder).
- `npx wrangler deploy --dry-run` — bundle builds with every binding:
  `USER_STATE`, `TENANT_KV`, `ORDER_IMPORTS`, `AUTH_DB`, `HYPERDRIVE`,
  `HYPERDRIVE_ENTERPRISE`, `AI`.
- `npx wrangler queues list` — `learn-mcp-step-12-order-imports` shows 1
  producer + 1 consumer; `learn-mcp-step-12-order-imports-dlq` shows 1 consumer.
- Worker secrets set with `wrangler secret put` and a plain `npm run deploy`
  right after; the deploy uploaded `learn-mcp-step-12` with the Worker URL, the
  `ORDER_IMPORTS` producer and both consumers.
- **Four real-Postgres RLS matrices** —
  `ALLOW_DB_WRITES=1 npm run db:verify`, `db:verify:self-test`,
  `db:verify:enterprise`, `db:verify:enterprise:self-test` — **all four passed**
  (`All RLS checks passed.`) on the step-12 branches, including `imports` and
  `import_rows` policy + no-`TRUNCATE` checks and the import SQL checks.
  `step-12` / `step-12-enterprise` migration `009` confirmed applied.
- **Live OAuth 2.1 + PKCE smoke test** (both companies, dynamic client
  registration + consent + token exchange, then JSON-RPC over `/mcp`):
  **50/50 checks passed** (clean re-run 2026-12-23 after adding
  `nodejs_compat`; an earlier attempt hit one transient `503` on a
  `get_import_status` retry):
  - unauthenticated `/mcp` → `401` + `WWW-Authenticate`; `GET /` → `200`;
  - `initialize` → `serverInfo.name = learn-mcp-step-12`; `tools/list` lists
    **20 tools** including `bulk_import_orders` and `get_import_status` with
    the exact annotations and only `csv` / `importId` inputs; no tool accepts a
    tenant-ID input;
  - shared company imported a **55-row CSV (40 valid, 15 deliberately bad:
    quantity 0, missing customer, impossible date 2026-02-30, bad status
    `shipped`, missing product)** in **2 batches**: `bulk_import_orders`
    returned immediately with an `imp-…` ID, `rowCount: 55`, `batchCount: 2`,
    "not saved yet"; `get_import_status` answered immediately with
    `processing`; after the consumer finished (about 3 minutes for 55 rows
    through Hyperdrive; small imports finish in ~1–2 s), status was
    `completed`, **40 done / 15 failed / 0 pending**, listed the first 10 failed
    rows with reasons, and added the summary `6 x quantity must be a whole
    number between 1 and 1000000.`, `3 x Customer not found in this company.`,
    `3 x status must be one of: paid, pending, cancelled.`, `2 x order_date must
    be a real calendar date in YYYY-MM-DD form.`, `1 x Product not found in this
    company.` while omitting rows 48 and 54 (past the first 10);
  - `list_orders` showed **exactly the 40 valid imported orders**, all with the
    deterministic `IMP-<importId>-R<rowNo>` IDs, no duplicates and no order
    for any failed row; imported orders kept their CSV date (including rows
    51–53 in the second batch on 2031-03-02), status and customer; the
    enterprise company's `list_orders` never showed them;
  - enterprise `get_import_status` for the shared import ID and shared
    `get_import_status` for unknown `imp-doesnotexist` both answered "was not
    found for your account in this company" without leaking counts;
  - a second shared import got a different ID, finished with 1 done, saved its
    one order with its deterministic ID, and left the first import's status
    unchanged;
  - enterprise invalid CSVs (wrong header, header only/no data rows, 1,001 data
    rows, oversized >128 KB) were each rejected with the specific message and
    recorded no import; enterprise's 2-row import finished `completed` with 2
    done, and its two deterministic orders appeared only in enterprise's
    `list_orders`; shared could not read enterprise's import status;
  - with the shared user temporarily set to `role = 'member'` in D1,
    `bulk_import_orders` returned `Forbidden (403): only company admins can
    bulk import orders…` and created no orders; the role was restored to its
    previous value afterwards;
  - rate limit (enterprise): `clear_draft` was called until the 60-second
    window was full (`Rate limit reached: at most 20 write tool calls per user
    per minute. Try again in N second(s) (at …). Retrying sooner will not
    work.`), then the very next `bulk_import_orders` was refused with the same
    message; read-only `get_import_status` still worked at the limit, and the
    shared account's status reads were unaffected;
  - all 160 Worker log events captured during the run were `ok` (no errors or
    exceptions).

## Test checklist: Claude and ChatGPT

Connect both clients to **https://learn-mcp-step-12.komal-mcp.workers.dev/mcp**
(exact URL, no trailing slash), sign in when asked. Use the **shared** account
(`komalfareed93@gmail.com`) for rows 1–4 and the **enterprise** account
(`programmerkomal22@gmail.com`) for rows 5–6. The engineer password for these
demo accounts is in the git-ignored `.dev.vars`.

Sample CSV with three valid rows and four deliberately bad rows for the shared
company (catalog customer `cust-5`, product `prod-1`):

```csv
customer_id,product_id,quantity,order_date,status
cust-5,prod-1,2,2027-01-15,paid
cust-5,prod-1,1,2027-01-16,pending
cust-5,prod-1,0,2027-01-17,paid
cust-5,prod-1,1,2027-02-30,paid
cust-5,prod-1,1,2027-01-18,shipped
cust-missing,prod-1,1,2027-01-19,paid
cust-5,prod-1,3,2027-01-20,paid
```

| # | Prompt | Expect |
| --- | --- | --- |
| 1 | "Import these orders with bulk_import_orders:\n\n`<paste the sample CSV>`" | `bulk_import_orders` is called once; the reply gives an `imp-…` import ID, says 7 rows went into 1 batch, and that nothing is saved yet (the tool answers immediately) |
| 2 | "Check the import status for `imp-…`. Keep checking until it finishes." | `get_import_status` shows processing, then `completed`: 7 total, **3 done, 4 failed, 0 pending**; failed rows listed with reasons (quantity must be a whole number…, order_date must be a real calendar date…, status must be one of…, Customer not found in this company.) |
| 3 | "List my orders from 2027-01-15 to 2027-01-20." | Only the 3 valid imported orders appear, with IDs `IMP-<importId>-R1`, `IMP-…-R2` and `IMP-…-R7` (rows 3, 4, 5 and 6 produced no orders) |
| 4 | "Check status for `imp-doesnotexist`." | `get_import_status` answers that the import was not found for your account in this company |
| 5 | Signed in as the enterprise account: "Import this CSV with bulk_import_orders:\n\ncustomer_id,product_id,quantity,order_date,status\ncust-5,prod-1,2,2027-01-15,paid" then "Check the status of `imp-<shared's ID>`." | Its own import finishes with 1 done and its order appears only in enterprise's `list_orders`; reading the shared company's import ID returns "not found for your account in this company" |
| 6 | As the enterprise account: trigger the write rate limit (repeat write calls such as `clear_draft` until refused), then immediately ask to run `bulk_import_orders` once more, then "What is the status of my import?" | The write is refused with the rate-limit message ("at most 20 write tool calls per user per minute", "Try again in N second(s)", "Retrying sooner will not work"); read-only `get_import_status` still works during the wait |
| 7 | After the import finishes, "How many failures were there and why?" | The model summarizes the failed rows from `get_import_status`; for larger files it uses the top-reasons summary instead of listing every row |

Sample prompt for a larger test (optional): paste a CSV with ~60 valid rows to
see `batchCount: 2`, then poll `get_import_status`. Because each row is a
separate Neon transaction through Hyperdrive, a big import can take a few
minutes; the tool returning at once and status moving from `processing` to
`completed` is the background behaviour to look for.

### How to check the queues in the Cloudflare dashboard

1. Open **Cloudflare Dashboard → Workers & Pages → Queues**.
2. `learn-mcp-step-12-order-imports` shows the main queue (producer
   `learn-mcp-step-12`, consumer `learn-mcp-step-12`):
   **Messages**, **In-flight**, **Retries** and **Delayed** graphs; the
   **Messages** tab lets you inspect or pause the queue.
3. `learn-mcp-step-12-order-imports-dlq` is the dead-letter queue. During a
   normal import it stays empty; a message appears there only after the main
   queue's 5 retries are exhausted. The DLQ consumer then marks that message's
   pending rows failed so `get_import_status` can show the "moved to the
   dead-letter queue" reason.
4. `npx wrangler queues info learn-mcp-step-12-order-imports` and
   `npx wrangler tail learn-mcp-step-12` give the same view from the CLI.

### How to confirm the import really runs in the background

- `bulk_import_orders` returns "not saved yet" with an import ID; the orders
  appear later in `list_orders` and `get_import_status` even if the client
  stops polling or the chat turn ends — the Worker's `queue()` handler runs
  outside the request.
- The orders are written through the same tenant router and RLS as
  `create_order`; the enterprise and shared companies never see each other's
  imports or imported orders.
- Bad rows never disappear silently: they are `failed` rows with reasons in
  `get_import_status`, and a retried or duplicate message never creates a
  second order because the order ID is derived from the import ID and row
  number.

## Practice

The bootcamp page for this step has fifteen practice questions. Answer them on
your own first, write your answers on one line here, and only then open the
answer key on the page:

```text
Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _
```

The reading covered: Cloudflare Queues — producers, consumers, batches,
at-least-once delivery and idempotent writes, retries and dead-letter queues,
work that is safe to repeat, errors that say what to do next, choosing a Queue
versus a Workflow (step 13), runtime authority re-checks for background work,
and how the MCP File Uploads extension would move the CSV out of the tool call.

## What remains for you

1. **Capture `claude.png` and `chatgpt.png`.** Connect Claude and ChatGPT to
   `https://learn-mcp-step-12.komal-mcp.workers.dev/mcp`, sign in as the shared
   demo account, paste the sample CSV above (or your own with a few bad rows)
   so `bulk_import_orders` starts an import, then show `get_import_status`
   reporting the finished import with its failed rows and reasons. Save the two
   screenshots as `claude.png` and `chatgpt.png` in this folder and fill the
   table below.
2. **Practice answers.** When your bootcamp gives you this step's practice
   questions, answer them yourself and fill in the `Practice:` line above.
3. **Commit, push and tag `step-12-done`.** Include this whole
   `step-12-queues/` folder and the new
   `.github/workflows/step-12-queues.yml`. Never commit `.dev.vars`. (If step 11
   is being committed in the same sitting, commit it separately first and tag
   `step-11-done`.)
4. **Update the bootcamp form** (fork URL, last step `12`, live server URL
   `https://learn-mcp-step-12.komal-mcp.workers.dev/mcp`). No project-defence
   recording is required for this step — defences are recorded only at
   milestone steps (4, 8, 10, 15, 18 and 21).
5. Optional: put a real `WORKERS_AI_API_TOKEN` in `.dev.vars` so `npm run embed`
   / `eval:retrieval:real` run without borrowing the wrangler OAuth session.

Everything else for this step is already done in the repository and Cloudflare:
code, tests, CI workflow, D1, KV, both queues and both consumers, both
Hyperdrive configs, both `step-12` Neon branches with migration 009 and seeds,
the four RLS matrices, the retrieval eval, the deployed Worker and the live
smoke test. The step-11 account-limit work (deleting five old step-06/07/08
Hyperdrive configs with approval and creating the `learn-mcp-part2` Neon
project) was completed earlier; no step-11/step-10 resources were changed for
step 12.

## Project defence

Not required for this step (milestone defences are steps 4, 8, 10, 15, 18 and 21).

## Screenshots

To capture (then replace this line with the table):

| File | What it should show |
| --- | --- |
| `claude.png` | Claude connected to `learn-mcp-step-12.komal-mcp.workers.dev/mcp`: `bulk_import_orders` accepting a CSV and returning an import ID, then `get_import_status` showing the finished import with rows done and failed rows with their reasons |
| `chatgpt.png` | ChatGPT connected to the same `/mcp` URL showing a bulk import being started and its status, including failed rows with reasons |

## Reflection

What I learned: a queue splits work that is too big or slow for one tool call
into small independent messages, and at-least-once delivery means every write
has to be safe to repeat. Here the tenant envelope travels with every batch,
the consumer re-checks the user's current membership and role in D1 before any
write, and Neon itself enforces the company boundary through forced RLS — so a
background job started by one user can never write into another company or keep
writing after that user is removed. Deterministic order IDs from the import ID
and row number, plus status-guarded row updates, make duplicate delivery and
crash-retries harmless, while the DLQ makes exhausted retries visible instead
of losing rows silently.

What was hard and how I got past it: the first live smoke run showed a 55-row
import (two batches) taking about three minutes because every row is a separate
Neon transaction through Hyperdrive, so the test had to poll on `completed`
with a generous timeout rather than assume a fixed wait; and determining where
retry ends and permanent failure starts (SQLSTATE class 22/23 for one row vs
connection/deadlock/timeout errors for the whole message) took testing both
sides with fakes. A separate production quirk was intermittent `503` /
`exceededCpu` on sign-in for both step-11 and step-12: adding the explicit
`nodejs_compat` flag and redeploying (not just setting secrets) made sign-in
stable on both Workers.

What I will learn next on my own: how Workflows (step 13) change the design
when a job has ordered steps, waits and a status the model can check, and how
to tune queue batch size, concurrency and retry delay against real Neon
latency and observe dead-lettered messages with alerts instead of only during a
manual smoke test.

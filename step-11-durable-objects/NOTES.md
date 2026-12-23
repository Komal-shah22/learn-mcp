https://learn-mcp-step-11.komal-mcp.workers.dev/mcp

# Step 11 Notes: Per-User State with Durable Objects

Live `/mcp` URL: **https://learn-mcp-step-11.komal-mcp.workers.dev/mcp** — deployed
and verified on 2026-12-22 (unauthenticated `/mcp` answers `401` with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`).

Stockroom's step-10 server now keeps each signed-in user's short-lived state in
a **`UserState` Durable Object**, one per user, named
`org:<orgId>:user:<userId>`. The object holds a draft order the user builds over
several tool calls and a sliding-window counter that enforces **at most 20
write-tool calls per user per minute**. A 24-hour alarm deletes drafts left
untouched. `/mcp` itself stays stateless: it is still served by
`createMcpHandler(() => createMultiTenantSalesServer(deps))`, created per
request, and the Durable Object is reached by name from the verified tenant
context.

## What shipped

- **`src/user-state.ts`** — the `UserState` Durable Object (exported from
  `src/index.ts`, which is the Worker's main module) and its helpers:
  - `userStateObjectName(ctx)` = `tenantObjectName(ctx, "user", ctx.userId)` →
    `org:<orgId>:user:<userId>`. The name is built only from the verified
    `TenantContext`; no tool accepts an org or user ID. The constructor refuses
    to start unless its name matches `^org:[^:]+:user:[^:]+$` (fail closed).
  - SQLite-backed storage (`state` key/value table + `write_hits` table) created
    in the constructor with `ctx.storage.sql`. Synchronous SQL statements run
    to completion without yielding, so the rate-limit check-and-insert and draft
    updates are atomic even under truly simultaneous calls.
  - `checkWriteLimit(now?)` — deletes hits older than 60 s, refuses if 20 hits
    remain, otherwise inserts this call's hit. A refused call is **not** added to
    the window, so retrying sooner keeps the same wait and never pushes the
    reset time out. It returns the limit, remaining count, `retryAfterSeconds`
    (until the oldest hit leaves the window) and `resetAt`.
  - `addToDraft`, `getDraft`, `clearDraft`, `prepareSubmit`, `completeSubmit`,
    and `alarm()`. `addToDraft` merges a repeated `productId` into its existing
    line, caps a draft at 20 distinct lines and 10,000 units per line. Every
    touch resets the alarm to `now + 24 h`.
  - `draftOrderId(draftId)` — deterministic order ID derived from the draft's
    UUID, e.g. `ORD-4CA2CC230133`. Only `submit_draft` passes it to
    `sales.createOrder`, so a retried submit resolves to the same Neon primary
    key instead of inserting a duplicate.
- **`src/sales-service.ts`** — `CreateOrderInput` gains an optional internal
  `orderId` (never exposed on any tool schema). `createOrder` checks for an
  existing order with that ID inside the tenant transaction and returns it if
  present, so both the Postgres service and `FakeSalesStore` are idempotent for
  draft submissions.
- **Four new MCP tools** in `src/index.ts` (server now advertises **18 tools**):

  | Tool | Annotations (readOnly / destructive / idempotent / openWorld) | What it does |
  | --- | --- | --- |
  | `add_to_draft` | `false / false / false / false` | Sets `customerId`, `status` (`pending` default, or `paid`), or adds/increases `productId` + `quantity` (default 1). Rejects an empty change; at least one field is required. |
  | `view_draft` | `true / false / true / false` | Read-only view of the saved draft: customer, status, items, totals, `updatedAt` and `expiresAt`. Does not count toward the write limit. |
  | `clear_draft` | `false / true / true / false` | Deletes the saved draft (and the last-submission replay record). Already-submitted orders are untouched; safe to repeat. |
  | `submit_draft` | `false / false / true / false` | Validates the draft has a customer and at least one line, saves a real order through the same sales service and rules as `create_order` (current catalog prices, tenant-scoped customer/product checks), clears the draft only after Neon saved it, and replays the saved order on a retry. |

- **Write rate limit enforced first** — `enforceWriteLimit()` runs at the very
  start of every write tool before validation or any data access:
  `create_order`, `update_company_settings`, `update_company_playbook`,
  `invite_member`, `remove_member`, `add_policy_document`, `add_to_draft`,
  `clear_draft`, `submit_draft`. When the limit is reached the tool returns: 
  `Rate limit reached: at most 20 write tool calls per user per minute. Try
  again in N second(s) (at <ISO time>). Retrying sooner will not work.` Read
  tools (`view_draft`, `list_orders`, `get_sales_summary`, …) never consume the
  window. A failed/validation-rejected write call still counts as a call (the
  check happens first, as the README asks), and if the Durable Object itself
  errors, the tool fails closed with a retry message and writes nothing.
- **Alarm / eviction behaviour** — the Durable Object may be evicted from
  memory when idle, but its SQLite storage persists and the scheduled alarm
  wakes it from storage. `alarm()` re-reads the draft: if `updatedAtMs + 24 h`
  is still in the future (a stale/early alarm) it reschedules itself; otherwise
  it deletes the draft and clears the alarm. When there is no draft it just
  deletes the alarm. `completeSubmit` and `clearDraft` delete the alarm too.
- **`tests/tenancy/user-state.test.ts`** — 13 new tests (see below).
- **`wrangler.jsonc`** — `durable_objects.bindings` entry `USER_STATE` →
  `class_name: "UserState"`, plus `migrations` entry `tag: "v1"`,
  `new_sqlite_classes: ["UserState"]`. `compatibility_date` is `2026-12-21`
  (the newest date the installed workerd binary supports; the step was created
  2026-12-22) with `compatibility_flags: ["nodejs_compat"]`. Node.js
  compatibility is on by default from 2026-08-04, but the flag is kept
  explicit: while it was omitted, Better Auth's `sign-in/email` (scrypt through
  `node:crypto`) intermittently failed with `503`/`exceededCpu` on the free
  plan; adding the explicit flag and redeploying on 2026-12-23 made sign-in
  10/10 reliable.
- **`worker-configuration.d.ts`** regenerated with `npx wrangler types`
  (`USER_STATE: DurableObjectNamespace<import("./src/index").UserState>`).
- **`test/index.test.ts`** — added a config assertion for the `USER_STATE`
  binding, `UserState` class / `new_sqlite_classes` migration and the exported
  `UserState` class from `src/index.ts`.
- **`tests/tenancy/helpers.ts`** — `testUserState(ctx)` returns the real
  Durable Object stub (`env.USER_STATE.getByName(...)`) for a tenant context;
  the isolation, skills and widgets tests pass it in `ServerDeps.userState`.

### Stack note (README vs this repo)

The step README describes Durable Objects with `cloudflare.config.ts`, the
`cf` CLI and `exports.durableObject` from the newer Agents SDK layout. This
repository's actual stack is **`wrangler.jsonc` + wrangler 4.172.1 +
`agents/mcp/server`'s `createMcpHandler`**, so the binding is declared the
standard Wrangler way (`durable_objects.bindings` + `migrations` with
`new_sqlite_classes`), the class extends `DurableObject` from
`cloudflare:workers`, and it is exported from `src/index.ts` as a named export.
Behaviour is the same as the README asks.

## Cloudflare resources created for this step

- Worker: `learn-mcp-step-11` → **https://learn-mcp-step-11.komal-mcp.workers.dev**
- D1: `learn-mcp-step-11-auth` = `c068c185-fc08-4dfc-a6f1-8c125bd1d22b`
  (migrations `0001_better_auth.sql` and `0002_tenancy.sql` applied remotely)
- KV: `learn-mcp-step-11-tenant-kv` = `7b8a84cb57514ec59e6d3971436ab83d`
  (binding `TENANT_KV`)
- Durable Object: binding `USER_STATE`, class `UserState`, SQLite storage,
  migration tag `v1`
- Hyperdrive shared: `learn-mcp-step-11-db` = `4996ac738c534ac9814796d983cb9d24`
- Hyperdrive enterprise: `learn-mcp-step-11-enterprise-db` = `fba310efba04483298f656a807379f3b`
  (query caching disabled on both)
- Workers AI binding: `AI`
- Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-11.komal-mcp.workers.dev`)

### Account-limit notes (what changed for older steps)

- **Hyperdrive config limit (10) was full.** With the user's explicit approval,
  five old configs from steps 06–08 (shared + enterprise) were deleted to make
  room for the two step-11 configs. Steps 09 and 10 configs were left untouched;
  the live step-06/07/08 Workers no longer have working database configs behind
  their Hyperdrive bindings.
- **Neon branch limit (10) was hit in the `learn-mcp` project
  (`purple-violet-28999777`).** A second Neon project **`learn-mcp-part2`**
  (`steep-pine-70208712`, region `aws-ap-southeast-1`) was created and both
  step-11 branches were branched inside it; the `learn-mcp` project and its
  branches were not modified.

## Neon branches for this step

Project `learn-mcp-part2` = `steep-pine-70208712`:

- shared `step-11` = `br-fragrant-base-bi386vvu` →
  `ep-spring-breeze-bihinjra.c-5.ap-southeast-1.aws.neon.tech`
- enterprise `step-11-enterprise` = `br-bitter-rice-bi4yhg5j` →
  `ep-wispy-tooth-biysqy2u.c-5.ap-southeast-1.aws.neon.tech`

Both branches ran migrations `001`–`008` via `npm run db:migrate:tenants`. The
`stockroom_connector` password was re-set on each new branch (roles and
passwords are branch-scoped) and is stored only in the git-ignored `.dev.vars`;
both Hyperdrive configs point at these hosts with caching disabled.

Step-11 company org IDs (created by sign-up on the deployed Worker; the second
company was moved to the enterprise tier in the `tenant` registry row):

- shared: `596a9e77-6a86-4e8f-aae8-df7a3ff8d063` — "Komal Shared's Company",
  signed in as `komalfareed93@gmail.com`
- enterprise: `c3bd86d3-e42b-4c97-a060-2b65066ece28` — "Komal Enterprise's
  Company", `tier = 'enterprise'`, `databaseBinding = 'HYPERDRIVE_ENTERPRISE'`,
  signed in as `programmerkomal22@gmail.com`

Both companies were seeded with the demo catalog/orders (`npm run db:seed` for
the shared org, `npm run db:seed:enterprise` for the enterprise org).

## Verification runs (2026-12-22)

- `npm run typecheck` — clean (`wrangler types && tsc`, TypeScript 7 noEmit).
- `npm test` — **86/86 passed** across 8 test files (step 10 had 72 tests).
  New in `tests/tenancy/user-state.test.ts` (13 tests):
  - object name is `org:<orgId>:user:<userId>`; two different companies with
    the same userId get different names and different drafts/rate windows
    (neither sees the other's draft);
  - the four new tools' annotations match the table above and none accepts
    `orgId` / `userId` / `organizationId` / `tenantId`;
  - draft build over several calls: empty change rejected, customer set,
    two products added, repeated product merged (prod-1 ×2 + ×3 → ×5),
    status changed to `paid`, `view_draft` totals, `clear_draft` idempotent;
  - draft limits: 21st distinct line rejected with the 20-line message,
    quantity over 10,000 rejected;
  - `submit_draft`: refuses empty/incomplete drafts while keeping the draft
    saved, creates the real order with catalog prices, clears the draft only
    after saving, retry returns the same order as `already submitted` with no
    duplicate, simulates a crash after Neon saved but before `completeSubmit`
    (retry resolves to the same deterministic order ID, one order only), and
    keeps the draft when the customer or product does not belong to the company;
  - rate limit: 20 write calls succeed, 21st (and another write tool) is refused
    with refresh time + "Retrying sooner will not work", read-only `view_draft`
    still works; sliding-window test with an injected clock shows denied calls
    do not extend the window; **25 truly simultaneous** `Promise.all` calls to
    the stub allow exactly 20 and refuse 5, and 25 parallel MCP `clear_draft`
    tool calls through 25 server instances also allow exactly 20;
  - alarm: scheduled ~24 h after the last change, moved later by a touch,
    clears a 25-hour-old draft when invoked and clears the alarm, and
    reschedules instead of clearing when fired early;
  - `test/index.test.ts` verifies the `USER_STATE` binding, `UserState`
    migration/export and that main module keeps the stateless handler.
- `npm run check:skills` — shared skill on disk matches what the server serves.
- `npm run db:check-queries` — **35** business SQL statements, every one scoped
  by `org_id`; no inline business SQL outside `*_queries.ts`.
- `npm run eval:retrieval` — 10/10 found in the top three, 2/2 correct
  abstentions (test embedder).
- `npm run db:migrate:tenants` — migrations `001`–`008` present on both step-11
  branches (nothing new to apply for step 11 itself).
- `ALLOW_DB_WRITES=1 npm run db:verify`, `db:verify:self-test`,
  `db:verify:enterprise`, `db:verify:enterprise:self-test` — **all four passed**
  (`All RLS checks passed.`) on the step-11 branches, covering the connector
  role, forced RLS on all 8 business tables, cross-tenant reads/writes/deletes,
  missing-tenant fail-closed behaviour and the transaction-local
  `app.tenant_id`.
- `npx wrangler d1 migrations apply learn-mcp-step-11-auth --remote` — `0001`
  and `0002` applied.
- Worker secrets set with `wrangler secret put` and a plain `npm run deploy`
  right after; deploy succeeded with bindings `USER_STATE (UserState)`,
  `TENANT_KV`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE` and `AI`.
- **2026-12-23 re-verification after adding `compatibility_flags:
  ["nodejs_compat"]`:** `npm run deploy` again, then 10 consecutive
  `sign-in/email` requests all answered `200` (before the flag they
  intermittently returned `503`/`exceededCpu`).
- **Live OAuth 2.1 + PKCE smoke test** (both companies, dynamic client
  registration + consent + token exchange, then JSON-RPC over `/mcp`),
  **41/41 checks passed**:
  - unauthenticated `/mcp` → `401` + `WWW-Authenticate`; `GET /` → `200`;
  - `initialize` → `serverInfo.name = learn-mcp-step-11`; `tools/list` lists
    18 tools including all four draft tools, with the exact annotations above
    and no tenant-ID inputs;
  - shared account starts with an empty draft; `add_to_draft` set customer,
    added product ×2, added a second product, merged the first product to ×5;
    `view_draft` showed customer, 2 items, total quantity 6, expiry;
  - enterprise account's `view_draft` said "No draft order is saved" and its
    `submit_draft` was refused with "No draft order to submit" → separate
    per-user/per-company objects; enterprise built and cleared its own draft
    while the shared draft stayed byte-for-byte intact (same draftId/customer);
  - `submit_draft` on shared created `ORD-<draftId>`, total $149.50, both
    lines, cleared the draft; retrying `submit_draft` returned the same order
    with `alreadySubmitted: true`; `list_orders` contained that order exactly
    once; the enterprise `list_orders` never contained it;
  - an incomplete draft (customer only) was refused by `submit_draft` and
    stayed saved until `clear_draft` removed it;
  - rate limit (enterprise account): 20 write calls succeeded, the 21st
    `add_to_draft` was refused with `Rate limit reached: at most 20 write tool
    calls per user per minute. Try again in 42 second(s) (at ...). Retrying
    sooner will not work.`; `create_order` was refused with the same message;
    read-only `view_draft` still worked; the shared account still had its own
    separate write allowance (`clear_draft` succeeded).

## Test checklist: Claude and ChatGPT

Connect both clients to **https://learn-mcp-step-11.komal-mcp.workers.dev/mcp**
(exact URL, no trailing slash), sign in when asked, and run these. Sign in as
the **shared** account (`komalfareed93@gmail.com`) for rows 1–4 and as the
**enterprise** account (`programmerkomal22@gmail.com`) for rows 5–6. (The
engineer password for these demo accounts is in the git-ignored `.dev.vars`.)

| # | Prompt | Expect |
| --- | --- | --- |
| 1 | "Start a draft order for customer cust-5 and add 2 of product prod-1." | `add_to_draft` is called (maybe twice); the reply shows the draft with customer `cust-5` and `prod-1 x2`, status pending, and an expiry ~24 hours away |
| 2 | "Also add 1 of prod-2, and make it 3 more of prod-1." | The model uses `add_to_draft`; the draft now shows `prod-1 x5` and `prod-2 x1` (the repeated product was merged, not duplicated) |
| 3 | "Show me my draft." | `view_draft` returns the same draft (customer, items, totals, last updated, expires) without changing it |
| 4 | "Submit the draft." Then: "Submit it again." | First call creates an order `ORD-…`, reports ~$149.50 and says the draft was cleared; the second call returns the **same** order ID as "already submitted" and no second order appears in `list_orders` |
| 5 | Signed in as the enterprise account: "Show my draft." | "No draft order is saved for you." — the shared account's draft is not visible; this is the cross-company isolation check |
| 6 | As the enterprise account: "Clear the draft, then place a test order (or update our settings) 20 times rapidly, then one more time." (or simply repeat a write call 21 times in one turn) | The first 20 write calls succeed; the 21st returns the rate-limit message: at most 20 write calls per user per minute, "Try again in N second(s)", "Retrying sooner will not work". A read-only tool like `view_draft` or `list_orders` still works during the wait |
| 7 | During the rate-limit wait: "What's in my draft?" | Read-only `view_draft` still works and does not consume the write allowance |

**How to confirm the state really lives in the Durable Object**

- Tool calls for the same account in separate turns/messages see the same
  draft — it is not kept in Worker memory or sent back by the client.
- After roughly a minute of inactivity on that user (object may be evicted),
  `view_draft` still returns the saved draft (SQLite storage survives
  eviction); after 24 hours untouched the draft is gone (alarm clean-up).
- The shared and enterprise accounts never see each other's draft/rate window.

## Practice

The bootcamp page for this step has fifteen practice questions. Answer them on
your own first, write your answers on one line here, and only then open the
answer key on the page:

```text
Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _
```

The reading covered: Durable Objects — naming, SQLite storage, consistency and
alarms; Cloudflare's rate-limiting binding as the built-in alternative; MCP
handler API (why `/mcp` stays stateless and where per-user state belongs).

## What remains for you

1. **Capture `claude.png` and `chatgpt.png`.** Connect Claude and ChatGPT to
   `https://learn-mcp-step-11.komal-mcp.workers.dev/mcp`, sign in as the shared
   demo account, run a draft built over several messages → `submit_draft`, and
   trigger the rate-limit error (20+ write calls in a minute); save the two
   screenshots as `claude.png` and `chatgpt.png` in this folder and fill the
   table below.
2. **Practice answers.** When your bootcamp gives you this step's practice
   questions, answer them yourself and fill in the `Practice:` line above.
3. **Commit, push and tag `step-11-done`.** Include this whole
   `step-11-durable-objects/` folder and the new
   `.github/workflows/step-11-durable-objects.yml`. Never commit `.dev.vars`.
4. **Update the bootcamp form** (fork URL, last step `11`, live server URL).
   No project-defence recording is required for this step — defences are
   recorded only at milestone steps (4, 8, 10, 15, 18 and 21).
5. Optional: put a real `WORKERS_AI_API_TOKEN` in `.dev.vars` so `npm run embed`
   / `eval:retrieval:real` run without borrowing the wrangler OAuth session.

## Project defence

Not required for this step (milestone defences are steps 4, 8, 10, 15, 18 and 21).

## Screenshots

To capture (then replace this line with the table):

| File | What it should show |
| --- | --- |
| `claude.png` | Claude connected to `learn-mcp-step-11.komal-mcp.workers.dev/mcp`: a draft built over several messages with `add_to_draft`/`view_draft` → `submit_draft` creating the order and clearing the draft, plus the per-user rate-limit error when the 21st write call is attempted |
| `chatgpt.png` | ChatGPT connected to the same `/mcp` URL showing the draft/submit flow and/or the rate-limit message |

## Reflection

What I learned: a Durable Object is the right place for state that must be
exactly consistent between tool calls — a draft order and a 20-per-minute write
counter — while business rows stay in Neon; naming it from the verified tenant
context (`org:<orgId>:user:<userId>`) and letting its single-threaded SQLite
storage do check-and-insert atomically is what makes simultaneous calls safe.

What was hard and how I got past it: making `submit_draft` idempotent even if a
retry arrives after Neon saved the order but before the draft was cleared —
solved by deriving a deterministic order ID from the draft ID and having
`createOrder` return the existing row for that ID, then proving the crash
window in a unit test; also matching the actual Wrangler 4 stack (JSONC config,
`new_sqlite_classes` migration, exported class) instead of the README's
`cloudflare.config.ts` / `cf` CLI sketch, and debugging the workerd
compatibility-date ceiling (2026-12-21). Later, sign-in began returning
intermittent `exceededCpu` 503s without `nodejs_compat`; pinning the flag
explicitly fixed it while keeping the same package versions.

What I will learn next on my own: how Durable Object alarms behave under real
eviction and long idle periods in production, and how to compare a hand-built
per-user counter with Cloudflare's rate-limiting binding or per-tenant quotas
as usage grows.

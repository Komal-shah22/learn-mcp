https://learn-mcp-step-09.komal-mcp.workers.dev/mcp

# Step 09 Notes: Generative UI with MCP Apps

Live `/mcp` URL: **https://learn-mcp-step-09.komal-mcp.workers.dev/mcp** — deployed
and verified on 2026-12-17 (unauthenticated `/mcp` answers `401` with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`).

Stockroom's step 8 server now has a face. Three React widgets — an orders
table, a sales chart and an order-entry form — render inside the chat in Claude
and ChatGPT through the standard MCP Apps APIs (`@modelcontextprotocol/ext-apps`
only, nothing client-specific), and the model picks whichever fits the request.

## What shipped

- `widgets/src/orders-table.tsx` — **OrdersTable**, linked to `list_orders`.
  Renders the tool's `structuredContent` as an accessible table (semantic
  `<table>`, caption, `scope="col"`, status pills with text labels, tabular
  numerals), with loading / empty / error / text-fallback states and a
  **Load more** button that calls `list_orders` back through the host with the
  original filters plus the cursor.
- `widgets/src/sales-chart.tsx` — **SalesChart**, linked to
  `get_sales_summary`. CSS bar chart (no chart library) with total-revenue /
  top-group / group-count stats, `figcaption` and `aria-label`, scaled bars and
  the same four states.
- `widgets/src/order-form.tsx` — **OrderForm**, linked to the new
  `show_order_form` tool. Customer and product dropdowns come from the tool's
  options payload; on submit it calls **`create_order` back through the host**
  (`app.callServerTool`), then shows the created order and can send a summary
  to the chat with `app.sendMessage`. Line items are capped (20 lines,
  quantity ≤ 10,000), duplicate products are refused client-side with a clear
  message, and every field has a real `<label>`.
- `widgets/src/ui.tsx` — shared host hook (`useApp` + `useHostStyles`),
  host-theme CSS variables with `light-dark()` fallbacks, safe-area insets,
  currency/date formatting, structured-content parsing with a text fallback,
  and the shared styles.
- `scripts/build-widgets.mjs` — esbuild bundles each widget (React 19 +
  `@modelcontextprotocol/ext-apps` + widget code) into a single self-contained
  HTML document and writes `dist/widgets/*.html` plus the generated
  `src/widgets.generated.ts`. No CDN, no external `<script src>` or `<link>`,
  so the iframe CSP needs no extra domains. `build:widgets` runs as `predev`,
  `pretest`, `pretypecheck` and `predeploy`.
- `src/widgets.ts` — registers the three bundles as `ui://stockroom/*.html`
  resources with `registerAppResource` and `RESOURCE_MIME_TYPE`
  (`text/html;profile=mcp-app`), each with `_meta.ui.prefersBorder`.
- Tool → widget linkage: `list_orders`, `get_sales_summary` and
  `show_order_form` are registered with `registerAppTool` and
  `_meta.ui.resourceUri`; their descriptions tell the model which question
  answers with which screen. `create_order` stays a normal tool (the form
  calls it; the model may call it directly only when the user gave exact IDs
  and asked to skip the form).
- **Text fallback behind every screen**: every widget tool still returns a
  full text summary plus `structuredContent`, so a client that renders no MCP
  Apps shows a complete answer.
- **Tenant safety**: a widget never decides the company — it only renders the
  scoped result it was given, and every host callback (`list_orders`,
  `create_order`) re-resolves `TenantContext` from the verified token and
  re-checks membership/role and `org_id` in SQL. `test/widgets.test.ts` proves
  the linkage, the MIME type, the self-contained HTML, and that a forged
  cross-company customer ID through `create_order` fails with
  `Customer not found for this company.`

Prompts that should each produce a different widget (for the "model chooses"
check):

1. "Show me our recent orders" / "List this month's orders" → **OrdersTable**
2. "How did sales trend by month?" / "Chart revenue by product" → **SalesChart**
3. "Create an order for Lahore Mart with 2 cold boxes" → **OrderForm** (the
   model calls `show_order_form`, the user submits, the widget calls
   `create_order`)

## Cloudflare resources created for this step

- Worker: `learn-mcp-step-09`
- D1: `learn-mcp-step-09-auth` = `65b02767-2992-49e3-bcb8-89009367ee0a`
  (migrations `0001` and `0002` applied remotely)
- KV: `learn-mcp-step-09-tenant-kv` = `7a6d8cf218ae4393947c84dcec51574f`
  (binding `TENANT_KV`)
- Hyperdrive shared: `learn-mcp-step-09-db` = `33facdb954424a6aa14a4d3a0e944f5a`
- Hyperdrive enterprise: `learn-mcp-step-09-enterprise-db` =
  `407dab097d3144a39394b5a01436722e`
- Workers AI binding: `AI`
- Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-09.komal-mcp.workers.dev`)

## Neon branches for this step

Created with `neonctl` from the step-08 branches (project `learn-mcp`,
`purple-violet-28999777`):

- shared `step-09` = `br-autumn-cell-binynfyc` →
  `ep-round-night-binz7gen.c-5.ap-southeast-1.aws.neon.tech`
- enterprise `step-09-enterprise` = `br-shy-silence-biit72db` →
  `ep-bitter-water-bi5m7lpy.c-5.ap-southeast-1.aws.neon.tech`

Both branches inherited the full step-08 schema (migrations `001`–`007`,
including pgvector and RLS); `npm run db:migrate:tenants` confirms nothing is
pending. The `stockroom_connector` password was re-set on each branch (roles
and passwords are branch-scoped) and stored only in the git-ignored `.dev.vars`;
both Hyperdrive configs point at these hosts with caching disabled.

Step-09 company org ids (created by sign-up on the deployed Worker, one moved
to the enterprise tier):

- shared: `086e97db-f8e2-49d9-aa7a-921c7f18c676` — "Stockroom Shared (Step 09)"
- enterprise: `3fe40fca-e943-4302-948b-0a8813ea62e6` — "Stockroom Enterprise
  (Step 09)", `tier = 'enterprise'`, `databaseBinding = HYPERDRIVE_ENTERPRISE`

Both were seeded with the demo catalog/orders (`npm run db:seed` /
`db:seed:enterprise`), and the real `bge-m3` embed + retrieval eval were run
against them.

## Verification runs (2026-12-17)

- `npm run typecheck` — clean; `npm test` — **59/59 passed** (6 files, including
  `test/widgets.test.ts`); `npm run db:check-queries` — 33 statements, all
  org_id-scoped; `npm run eval:retrieval` — 10/10 found, 2/2 abstentions (test
  embedder).
- `npm run build:widgets` — orders-table 549 KB, sales-chart 549 KB,
  order-form 555 KB self-contained HTML (minified JS inline; well under a 1 MB
  cap), generated `src/widgets.generated.ts`.
- `npm run db:migrate:tenants` — all of `001`–`007` already applied on both
  `step-09` branches; no pending migrations.
- `ALLOW_DB_WRITES=1 npm run db:verify`, `db:verify:self-test`,
  `db:verify:enterprise`, `db:verify:enterprise:self-test` — all four end with
  `All RLS checks passed.` on the step-09 branches.
- Real embed: `npm run embed -- <shared-org-id> <enterprise-org-id>` with
  `@cf/baai/bge-m3` loaded 3 documents / 12 passages / 6 product embeddings per
  company (using the logged-in wrangler OAuth session, since
  `WORKERS_AI_API_TOKEN` in `.dev.vars` is still the placeholder).
- Real retrieval eval against the step-09 branches:

```text
Embedder: @cf/baai/bge-m3 (database passages)
Threshold: 0.50
Found in top three: 10/10 (minimum 10)
Correct abstentions: 2/2 (minimum 2)
Retrieval eval passed.
```

- Live OAuth 2.1 + PKCE smoke test on the deployed Worker (both companies,
  dynamic client registration + consent + token exchange, then JSON-RPC over
  `/mcp`):
  - `tools/list` — `list_orders` → `ui://stockroom/orders-table.html`,
    `get_sales_summary` → `ui://stockroom/sales-chart.html`,
    `show_order_form` → `ui://stockroom/order-form.html`; `create_order`
    correctly has no widget pointer.
  - `resources/list` — the three `ui://` resources plus the company's
    `order://` URIs (only the signed-in company's).
  - `resources/read` — each returns
    `mimeType: text/html;profile=mcp-app`, ~550 KB, `<!doctype html>`,
    `<div id="root">`, inline `<script type="module">`, **no** `<script src>`
    and no external `.js`/`.css` URLs.
  - `list_orders` — 10 orders, `structuredCacheScope: private`, text fallback
    present; shared and enterprise each see only their own rows.
  - `get_sales_summary` — 10 monthly rows with `groupBy`, `description`,
    `rows`, `cacheScope`.
  - `show_order_form` — shared returned 5 customers / 6 products for
    "Stockroom Shared (Step 09)"; enterprise returned its own list (including
    an enterprise-only probe customer) for "Stockroom Enterprise (Step 09)".
  - Widget callback path: `create_order` under the shared token created an
    order (total copied from catalog prices in one transaction,
    `cacheScope: private`); a forged `customerId` that exists only in the
    enterprise database failed with `Customer not found for this company.` and
    wrote nothing; the enterprise callback's order appeared only in the
    enterprise `list_orders`, never the shared one.
  - The probe rows from the smoke test were deleted afterwards, so both
    companies are back to the 13 seeded orders / 5 customers each.

## Test checklist: Claude (web and Desktop) and ChatGPT

Connect both clients to **`https://learn-mcp-step-09.komal-mcp.workers.dev/mcp`**
(exact URL, no trailing slash), sign in with the shared demo account when
asked, then run:

| # | Prompt | Expect |
| --- | --- | --- |
| 1 | "Show me our recent orders." | **OrdersTable** widget renders with rows, status pills, totals; the text answer behind it lists the same orders |
| 2 | "How did sales trend by month? Chart it." | **SalesChart** renders bars + total-revenue stats |
| 3 | "Create an order for Lahore Mart with 2 Insulated Cold Box 24L." | **OrderForm** opens with customer/product preselected; submit creates the order, shows the confirmation card, "Send summary to chat" posts a message |
| 4 | "Show me last month's orders only." | OrdersTable with the date filter applied (widget shows the filter in its subtitle) |
| 5 | Ask the OrdersTable "Load more" button | More rows append through a host tool callback; no duplicate rows |
| 6 | Toggle the host dark mode | Widget follows the host theme (no white box in dark mode, no black box in light mode) |
| 7 | Disconnect the connector, or use a client without MCP Apps | The same questions still get a complete **text** answer (the fallback) |
| 8 | Sign in as the enterprise account and repeat 1–3 | Only that company's rows/customers/products appear; company name differs |

Client differences to note while testing:

- **Claude (web/Desktop)** renders MCP Apps natively; the widget appears inline
  under the tool result and `sendMessage` shows up as a user message in the
  thread.
- **ChatGPT** renders the same `ui://` resource through its plugin surface;
  if a widget ever fails to render there, check that the tool's
  `_meta.ui.resourceUri` is present (the text fallback still answers).
- Both clients cap large tool results (~150k characters in Claude); our
  payloads are capped well below that (list ≤ 50 rows, summary groups ≤ 100,
  form options ≤ 100 each), and the widget loads extra pages through
  `callServerTool` instead of one giant result.
- Tool-callback buttons behave the same in both clients because they go
  through the host; a client that refused the callback would surface the
  widget's error banner instead of silent failure.

## Tenant isolation

- The widget renders only the `structuredContent` of its own company's tool
  result; it holds no company ID and cannot ask for another company's rows.
- Every widget callback is an ordinary `tools/call` with the same OAuth token,
  so `resolveTenantContext()` re-checks membership and role and every query is
  scoped by `ctx.orgId` (plus forced RLS in Postgres).
- `test/widgets.test.ts` + `tests/tenancy/` prove: the tool→resource linkage,
  the self-contained HTML (no external scripts), the app-only form options
  scoped per company, the `create_order` callback creating a real order, and a
  forged cross-company customer ID failing with the same
  `Customer not found for this company.` reply and writing nothing.
- The real RLS matrix (`db/verify-rls.ts`, all four commands) passes on the
  step-09 branches; `npm run db:check-queries` statically proves every
  business SQL statement names `org_id`.

## Practice

The practice questions for this step are not included in this repository's
`README.md`, so there are no answers to record yet. When you have them, put the
answers on one line here before checking the key, for example:

```text
Practice: 1 B, 2 D, 3 A
```

The reading covered: the MCP Apps overview, SEP-1865, the `ext-apps` SDK, and
20.9 "A text answer behind every screen" — the portability rule this step
proved in both clients.

## What remains for you

1. **Re-capture the Claude widget frame.** Both connectors are live and
   ChatGPT's `chatgpt-chat.png` already shows the OrdersTable rendering. In
   Claude, open the "Used Stockroom Step 09: Show Orders Table" card, click
   the chevron so the table renders inline, and save that view as
   `claude.png` (crop out anything private). Optional extra proof: run the
   chart and form prompts too and add `claude-chart.png` /
   `chatgpt-form.png`.
2. **Commit, push and tag `step-09-done`.** Include this whole
   `step-09-generative-ui-mcp-apps/` folder and the new
   `.github/workflows/step-09-widgets.yml`. Never commit `.dev.vars`.
3. **Record the project defence** (up to five minutes), add its link below,
   and update the bootcamp form (fork URL, last step, live server URL).
4. Optional: put a real `WORKERS_AI_API_TOKEN` in `.dev.vars` (Cloudflare
   dashboard → Workers AI → API token) so `npm run embed` /
   `eval:retrieval:real` run without borrowing the wrangler OAuth session.

## Project defence

Link: **pending**

## Screenshots

Both clients are connected to
`https://learn-mcp-step-09.komal-mcp.workers.dev/mcp` (verified 2026-12-18)
and the same prompt — "Show me our recent orders" — produced the OrdersTable
widget in each:

- `chatgpt.png` — ChatGPT plugin settings for **Stockroom Step 09**: connected
  account `komalfareed93@gmail.com`, plugin URL = the live `/mcp` URL.
- `chatgpt-chat.png` — **widget render in ChatGPT**: the OrdersTable with all
  10 rows, status pills (Paid / Cancelled / Pending), totals, the
  "More orders are available." footer with the **Load more** button, plus the
  text fallback table underneath.
- `claude.png` — Claude plugin page for **Stockroom Step 09** (custom
  connector `learn-mcp-step-09.komal-mcp.workers.dev`, Sign-in required,
  Connected).
- `claude-chat.png` — Claude thread "Recent orders overview": the same prompt,
  `Loaded Stockroom Step 09`, and the tool call
  "Used Stockroom Step 09: Show Orders Table" with the model's text summary
  (latest order, unpaid orders, follow-up filters). **The widget card itself
  is collapsed behind the chevron in this capture** — expand it and re-shoot so
  the table is visibly rendering inside Claude, then overwrite `claude.png`
  with that frame.

## Reflection

What I learned: a tool's `_meta.ui.resourceUri` is the whole bridge between a
tool and a screen, and keeping the widget a dumb renderer of already-scoped
`structuredContent` is what keeps generative UI inside the tenant boundary.

What was hard and how I got past it: bundling React into one CSP-safe HTML
file (solved with esbuild + `build:widgets` before every dev/test/deploy) and
driving the full OAuth/PKCE consent flow by hand for the live smoke test
(solved by registering the client with a session cookie and POSTing the consent
query exactly like the login page does).

What I will learn next on my own: how hosts implement the MCP Apps payload and
theme handoff in practice (the client support matrix), and how to shrink the
widget bundle further with `react-dom/client` production pruning so the
`ui://` resource ships well under 100 KB.

Live MCP URL: https://learn-mcp-step-05.komal-mcp.workers.dev/mcp

# Step 05 Notes: `learn-mcp-step-05`

## What was built

- Replaced the KV notes store with **Neon Postgres** (`pg` / `node-postgres`) while keeping **Cloudflare D1** for Better Auth (`AUTH_DB`).
- Added numbered SQL migrations in `db/migrations/` and a migration runner (`npm run db:migrate`) plus org seed script (`npm run db:seed`).
- Built three read-only, tenant-scoped MCP tools: `describe_schema`, `answer_business_question` (10 fixed parameterized queries), and `compare_designs` (`staging.flat_sales` vs. 3NF).

## Normalization Walkthrough (Flat -> 1NF -> 2NF -> 3NF)

1. **Unnormalized (`staging.flat_sales`, `001_staging_flat_sales.sql`):**
   - Repeats customer and product details on every order line.
   - **Update anomaly:** `Karachi Foods` has both `'Karachi'` and `'Lahore'` across rows; `Basmati Rice 5kg` has both `2200` and `2400` cents.
   - **Insert anomaly:** Cannot add a new product or customer without creating a fake order.
   - **Delete anomaly:** Deleting `ORD-1002` or `ORD-1012` erases the only record of that product/price if no other order references it.
2. **First Normal Form — 1NF (`staging.sales_1nf`, `002_1nf_atomic_sales.sql`):**
   - *Rule:* One atomic value per cell, no repeating groups.
   - *Fix:* Split comma-separated `product_name` cells (e.g. `'Basmati Rice 5kg, Cooking Oil 5L'`) into separate rows keyed by `(org_id, order_id, line_no)`.
3. **Second Normal Form — 2NF (`staging.orders_2nf` + `staging.order_items_2nf`, `003_2nf_orders_and_items.sql`):**
   - *Rule:* Every non-key column must depend on the whole primary key, not part of it.
   - *Fix:* Moved `order_date`, `status`, `customer_name`, `customer_email`, and `customer_city` into `orders_2nf` keyed by `(org_id, order_id)`.
4. **Third Normal Form — 3NF (`004_3nf_sales_schema.sql`):**
   - *Rule:* No non-key column depends on another non-key column.
   - *Fix:* Split into `customers`, `categories`, `products`, `orders`, and `order_items`, with `org_id` in every primary key and foreign key, plus `NOT NULL`, `CHECK`, and `UNIQUE` constraints.
   - *Deliberate copy on purpose:* `order_items.unit_price_cents` stays on each order line so updating `products.catalog_price_cents` never rewrites historical invoices.

## ER Diagram

```mermaid
erDiagram
  customers ||--o{ orders : places
  categories ||--o{ products : classifies
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "sold in"

  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  categories {
    text org_id PK
    text category_id PK
    text name
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    int catalog_price_cents
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  order_items {
    text org_id PK
    text order_id PK,FK
    int line_no PK
    text product_id FK
    int quantity
    int unit_price_cents
  }
```

## Commands

```bash
cd step-05-relational-databases
npm install
npx wrangler d1 create learn-mcp-step-05-auth
npx wrangler d1 migrations apply learn-mcp-step-05-auth --remote
# Add DATABASE_URL to .dev.vars, then:
npm run db:migrate
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
npx wrangler secret put DATABASE_URL
npm run typecheck
npm test
npm run deploy
```

## Verification & Client Testing

- **Deployed Worker:** `https://learn-mcp-step-05.komal-mcp.workers.dev/mcp`
- **Neon Migrations:** Applied `001` through `004` to the `step-05` Neon branch (`npm run db:migrate`).
- **Automated checks:** `npm run typecheck` and `npm test` (3/3 Vitest tests passing: `401 WWW-Authenticate`, 3NF schema keys, and parameterized `$1 = org_id` SQL checks).
- **Claude & ChatGPT:** Connected the live `/mcp` URL, signed in with Better Auth, and verified `describe_schema`, `answer_business_question`, and `compare_designs`; screenshots saved as `claude.png` and `chatgpt.png` (plus `claude-chat.png` and `chatgpt-chat.png`).

## Reflection

- **What I learned:** How 1NF, 2NF, and 3NF eliminate update/insert/delete anomalies, why `order_items.unit_price_cents` is a deliberate copy on purpose, and how composite `(org_id, ...)` keys prevent cross-tenant foreign-key references.
- **What was hard and how I got past it:** Connecting the Worker to a fresh Neon `step-05` branch, applying the 4 numbered migrations in order, and keeping `DATABASE_URL` only in `.dev.vars` and Wrangler secrets; verifying `.gitignore` and testing in both Claude and ChatGPT confirmed everything worked end-to-end.
- **What I will learn next on my own:** How to speed up Neon connections with Cloudflare Hyperdrive and enforce tenant isolation in Postgres itself using Row-Level Security (RLS) in Step 06.

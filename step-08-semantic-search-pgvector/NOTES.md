https://learn-mcp-step-08.komal-mcp.workers.dev/mcp

# Step 08 Notes: Search by Meaning with pgvector

Live `/mcp` URL: **https://learn-mcp-step-08.komal-mcp.workers.dev/mcp** — deployed
and verified on 2026-12-16 (unauthenticated `/mcp` answers `401` with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`).

Stockroom's step 7 server now answers policy and catalog questions by meaning.
Every answer cites a document and line, the search abstains below a threshold,
and a fixed question set runs in CI.

## What shipped

- `db/migrations/007_pgvector_policies.sql` enables `pgvector`, adds
  `policy_documents` and `policy_passages` (`org_id`, document, line, content,
  `embedding vector(1024)`), and adds `products.description` plus
  `description_embedding vector(1024)`.
- Both new tables have `ENABLE` and `FORCE ROW LEVEL SECURITY` with the same
  `tenant_isolation` policy as every other business table:
  `USING (org_id = current_setting('app.tenant_id', true))` and the matching
  `WITH CHECK`. The connector gets DML, never `TRUNCATE`; the owner also loses
  `TRUNCATE`.
- HNSW cosine indexes: `policy_passages_embedding_idx` and
  `products_description_embedding_idx`. At the demo's few hundred rows Postgres
  will usually choose a sequential scan; the index starts to matter at
  thousands of passages. Check with `EXPLAIN (ANALYZE, BUFFERS)` before and
  after.
- `src/embedding.ts` calls `@cf/baai/bge-m3` through the `AI` binding and fails
  loudly unless every vector has 1,024 finite numbers. `createTestEmbedder()` is
  a deterministic lexical embedder for tests and CI (no network, no secrets);
  set `EMBEDDER=test` (or pass `--test-embedder`) to select it outside tests.
- `search_sales_policy` (read-only) returns up to three passages with document,
  line and similarity, or `abstained: true` with an instruction to say the
  policies do not cover it.
- `find_products` (read-only) searches product descriptions by meaning inside
  the signed-in company.
- `add_policy_document` (admin only) splits one rule per line, embeds through
  the `AI` binding, and replaces the previous version of the document in one
  transaction. Members get a clear 403; oversized documents get a clear limit
  error.
- `db/policies.ts` seeds discounts, returns and credit terms for the shared and
  enterprise companies. The shared company allows 15% for a new customer; the
  enterprise company allows 10%, so the same question returns each company's own
  rule.
- `evals/retrieval.json` has twelve questions, six per company: five answerable
  plus one off-topic expecting `abstain`.
- `npm run eval:retrieval` runs the question set with seed passages and the test
  embedder (CI mode). `npm run eval:retrieval:real -- <shared-org-id>
  <enterprise-org-id>` reads the real Neon passages and embeds questions with
  `bge-m3`.

## Cloudflare resources created for this step

- Worker: `learn-mcp-step-08`
- D1: `learn-mcp-step-08-auth` = `cda99ae8-f08c-44c4-ad6d-e701e9707f67`
  (migrations `0001` and `0002` already applied remotely)
- KV: `learn-mcp-step-08-tenant-kv` = `1a546ff237874963b5281b7c7a014338`
  (binding `TENANT_KV`)
- Hyperdrive shared: `learn-mcp-step-08-db` = `e32f4d67b2b54ea09489c6e287c819c1`
- Hyperdrive enterprise: `learn-mcp-step-08-enterprise-db` =
  `548d5d6432964387afdf11d5fae96736`
- Workers AI binding: `AI`
- Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-08.komal-mcp.workers.dev`) set on `learn-mcp-step-08`

Both Hyperdrive configs were updated to this step's Neon branches on 2026-12-16:
shared `learn-mcp-step-08-db` → `ep-dawn-hill-bib80bcx.c-5.ap-southeast-1.aws.neon.tech`,
enterprise `learn-mcp-step-08-enterprise-db` →
`ep-wild-poetry-biu0zkgy.c-5.ap-southeast-1.aws.neon.tech` (both as
`stockroom_connector`, caching disabled).

Step-08 company org ids (created by sign-up on the deployed Worker, one moved to
the enterprise tier):

- shared: `6f09842c-a0d9-43f8-b971-4c1f4f027fb9`
- enterprise: `a50b49cb-8e2d-48fb-bce9-085fb045e6a4`

## Verification runs (2026-12-16)

- `npm run typecheck` — clean; `npm test` — 53/53 passed;
  `npm run db:check-queries` — 31 statements, all org_id-scoped;
  `npm run eval:retrieval` — 10/10 found, 2/2 abstentions (test embedder).
- `npm run db:migrate:tenants` — `007_pgvector_policies.sql` applied to both
  `step-08` Neon branches.
- `ALLOW_DB_WRITES=1 npm run db:verify`, `db:verify:self-test`,
  `db:verify:enterprise`, `db:verify:enterprise:self-test` — all four end with
  `All RLS checks passed.`
- Real embed: `npm run embed -- <shared-org-id> <enterprise-org-id>` with
  `@cf/baai/bge-m3` loaded 3 documents / 12 passages / 6 product embeddings per
  company.
- Live smoke test on the deployed Worker (OAuth 2.1 + PKCE against `/mcp`):
  shared company got `discounts` line 3 = 15% and email 30-day returns;
  enterprise company got `discounts` line 3 = 10% and 14-day returns;
  parental-leave and pets questions abstained in both; `find_products` returned
  `prod-6 Insulated Cold Box 24L`; `add_policy_document` saved a temporary
  document that was immediately searchable and was deleted afterwards.

## Threshold and measurements

- Real model threshold: **0.50** cosine similarity (`DEFAULT_MIN_SIMILARITY`).
- Test embedder threshold: **0.20**, because the lexical test space has a
  different similarity distribution.
- CI thresholds: at least **9/10** answerable questions found in the top three
  and **2/2** correct abstentions. The bar is deliberately not 10/10 in CI so a
  harmless wording change in the test embedder does not block a build; the real
  run is expected to hold 10/10.
- Local seed run (test embedder), 2026-12-15:

```text
Embedder: test-lexical-embedder (seed passages)
Threshold: 0.20
Found in top three: 10/10 (minimum 9)
Correct abstentions: 2/2 (minimum 2)
Retrieval eval passed.
```

Real-model run against the `step-08` Neon branches, 2026-12-16:

```text
Embedder: @cf/baai/bge-m3 through the Workers AI REST API.
Threshold: 0.50
Found in top three: 10/10 (minimum 10)
Correct abstentions: 2/2 (minimum 2)
Retrieval eval passed.
```

Per-question similarities (real model): shared 0.851, 0.709, 0.665, 0.643,
0.817; enterprise 0.774, 0.758, 0.730, 0.676, 0.767. The threshold 0.50 has a
comfortable margin on both sides (lowest answerable 0.643, both off-topic
questions abstained).

## Tenant isolation

- Passages and embeddings are ordinary business rows: `org_id` in every key,
  forced RLS, and every query also names `org_id = $1` so the static check
  (`npm run db:check-queries`) catches a missing filter.
- Search runs only inside the step-7 tenant runner
  (`set_config('app.tenant_id', $1, true)` in one transaction); the company
  never comes from tool input.
- `test/retrieval.test.ts` proves one company's question returns its own rule
  and never the other company's passage, including when both companies have a
  document with the same `documentId` and line number.
- `db/verify-rls.ts` now includes both policy tables in the data matrix, checks
  `vector(1024)` column types and both HNSW indexes, plus the connector's DML
  and no-`TRUNCATE` privileges.

## Cost and indexing

- Workers AI's free daily allowance covers this demo by a wide margin. Beyond
  the allowance, `bge-m3` is billed per input token (see the pricing link in the
  step README); embedding a thousand short passages costs a fraction of a cent.
- Storage per passage: 1,024 float4 values = 4,096 bytes, plus the text and row
  overhead. A thousand passages is roughly 4–8 MB including the HNSW index.
- Use `EXPLAIN (ANALYZE, BUFFERS) SELECT ... ORDER BY embedding <=> $2::vector
  LIMIT 3` on a realistic table. Below a few thousand rows a sequential scan is
  expected and fine; above that the HNSW index should appear.

## Done during setup (previously manual steps 1–7)

Steps 1–7 from the original checklist are completed: both `step-08` Neon
branches (shared `ep-dawn-hill-bib80bcx`, enterprise `ep-wild-poetry-biu0zkgy`)
were created and have `007_pgvector_policies.sql` applied, Hyperdrive, `.dev.vars`
and the Worker secret `BETTER_AUTH_URL` are set, the Worker is
deployed, both companies were signed up (one moved to `enterprise` /
`HYPERDRIVE_ENTERPRISE`), both were seeded, the real `bge-m3` embed and the real
retrieval eval passed.

The real `bge-m3` embed/eval runs above used the logged-in `wrangler` OAuth
session, because `WORKERS_AI_API_TOKEN` in `.dev.vars` is still the placeholder.
To rerun them yourself later, create a Workers AI API token (Cloudflare dashboard
→ Workers AI → API token with read access) and put it in `.dev.vars` as
`WORKERS_AI_API_TOKEN` (`.dev.vars` is git-ignored; never commit it). Then:

```powershell
npm run embed -- 6f09842c-a0d9-43f8-b971-4c1f4f027fb9 a50b49cb-8e2d-48fb-bce9-085fb045e6a4
npm run eval:retrieval:real -- 6f09842c-a0d9-43f8-b971-4c1f4f027fb9 a50b49cb-8e2d-48fb-bce9-085fb045e6a4
```

The two demo accounts use the same emails as step 7; their password is in the
local (git-ignored) `.dev.vars` as `DEMO_ACCOUNT_PASSWORD`.

## What remains for you

1. **Both clients connected and verified (shared company).** Claude and
   ChatGPT plugins are both connected to
   `https://learn-mcp-step-08.komal-mcp.workers.dev/mcp` (exact URL, no
   trailing slash) and answered the first prompt correctly:
   - "Can I give a new customer 15% off their first order?" → cited the
     shared company's Discount Policy (15%) and Credit Terms (first three
     orders COD). **Done in Claude and ChatGPT** — `claude.png` and
     `chatgpt.png` captured.
   - Optional extra checks if you want more evidence: "What is the parental
     leave policy?" (should abstain), "Do you sell anything for keeping
     vaccines cold?" (Insulated Cold Box 24L), "What is our returns rule for
     opened items?" (returns document + line), and the enterprise account
     (10% discount).
2. **Commit, push, tag `step-08-done`.** Remember to include the new
   `.github/workflows/step-08-retrieval.yml` and the `step-08-semantic-search-pgvector/`
   folder. `.dev.vars` stays uncommitted.
3. **Record the project defence** (up to five minutes), add its link below, and
   submit the bootcamp form.

## Project defence

Link: **pending**

## Screenshots

- `claude.png`: captured (`claude-chat.png` is the original copy) — Claude custom connector connected to `https://learn-mcp-step-08.komal-mcp.workers.dev/mcp` and answered "Can I give a new customer 15% off their first order?" citing Discount Policy line 3 (15%, shared company) and Credit Terms line 3 (first three orders).
- `chatgpt.png`: captured — ChatGPT plugin settings showing **Stockroom Step 08** connected as `komalfareed93@gmail.com` with URL `https://learn-mcp-step-08.komal-mcp.workers.dev/mcp`. `chatgpt-chat.png` is the matching chat screenshot: ChatGPT answered the same 15% first-order question citing the Discount Policy and Credit Terms (first three orders COD).

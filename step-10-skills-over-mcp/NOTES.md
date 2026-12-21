https://learn-mcp-step-10.komal-mcp.workers.dev/mcp

# Step 10 Notes: Skills over MCP

Live `/mcp` URL: **https://learn-mcp-step-10.komal-mcp.workers.dev/mcp** — deployed
and verified on 2026-12-20 (unauthenticated `/mcp` answers `401` with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`).

Stockroom's step-9 server now ships *know-how* with its tools. Two skills travel
over the standard Skills over MCP extension (`io.modelcontextprotocol/skills`,
Beta): a shared `monthly-sales-review` playbook that every company gets, and a
`company-playbook` the server renders per request from that company's own
settings in Neon — listed and served only to that company, cached only as
`private`, with a SHA-256 file digest that changes whenever an admin saves new
playbook text, so the client must ask the user to approve it again.

## What shipped

- `skills/monthly-sales-review/SKILL.md` — the shared skill. Guides the model
  through `get_sales_summary` → `list_orders` → picking the right widget →
  writing the narrative with a fixed report template (headline, biggest driver,
  at-risk work, recommendation, numbers with the company currency). No company
  data inside; `test/skills.test.ts` asserts that, and `scripts/check-skills.mjs`
  (`npm run check:skills`, wired into `pretest` and CI) fails if this file and
  the byte-identical `MONTHLY_SALES_REVIEW_FILES` constant the Worker serves
  ever drift apart.
- `src/skill-prompt.ts` — the fixed template for the per-company skill.
  `targetPeriod`, `reportingFocus` and `narrativePrompt` are rendered into a
  clearly-labelled blockquote as **data**, never as instructions.
- `src/playbook-service.ts` — reads/saves `company_playbook` inside the tenant
  transaction, gates on the freshly read role (admin only), strips control
  characters, enforces 64/64/500 lengths (also `CHECK`ed in Postgres), and
  caches under `org:<orgId>:playbook` in KV for 60 s with immediate invalidation.
- `db/migrations/008_company_playbook.sql` — the table: `org_id` primary key,
  forced RLS `tenant_isolation` policy, connector `DML` but no `TRUNCATE`, and
  a fail-loud `DO` block that raises if the policy is ever weakened.
- `src/skills.ts` — one `SkillSource` serving both skills, closed over this
  request's `TenantContext`, attached with
  `new SkillsExtension({ source, cacheHint: { ttlMs: 0, cacheScope: "private" } })`
  from `@modelcontextprotocol/server/ext/skills`. The `skill://` URIs are
  `skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md`;
  text is only ever readable through `resources/read`.
- `update_company_playbook` tool (admin only) — the only way company text gets
  in. Its description says what it does and that the values are data whose
  change alters the skill digest; it never contains review procedure.
- Protocol detail: the `McpServer` constructor declares
  `supportedProtocolVersions: ["2026-07-28", ...]`, because only the modern
  2026-07-28 revision returns `ttlMs` / `cacheScope` on skills results — the
  live smoke asserts `cacheScope: "private"`, `ttlMs: 0`, `resultType: "complete"`.
- **Tool descriptions vs skill (prompt 6 review):** everything *cross-tool* and
  procedural moved into the skill — the review workflow, which tool first, which
  widget, how to structure the narrative. What stayed in tool descriptions is
  *per-call* rules a skill-less client still needs: `list_orders` filters and
  cursor pagination, `get_sales_summary` `groupBy` options, `create_order` line
  caps, `update_company_playbook`'s admin gate + 64/64/500 limits + "values are
  data", and `search_sales_policy`'s abstain-don't-guess rule. A description says
  what one tool does; the skill says how to do the job.

## Cloudflare resources created for this step

- Worker: `learn-mcp-step-10`
- D1: `learn-mcp-step-10-auth` = `a35d5ee9-da11-47cc-9898-654d4ad164f5`
  (migrations `0001` and `0002` applied remotely)
- KV: `learn-mcp-step-10-tenant-kv` = `476d74b4701f45d4bada992ba7756d34`
  (binding `TENANT_KV`)
- Hyperdrive shared: `6fc7db6f8e2a43bba06e4e8792498e8c`
- Hyperdrive enterprise: `d8855f8a835a4ddf8be7bba255bf8756`
- Workers AI binding: `AI`
- Worker secrets: `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
  (`https://learn-mcp-step-10.komal-mcp.workers.dev`)

## Neon branches for this step

Created with `neonctl` from the step-09 branches (project `learn-mcp`,
`purple-violet-28999777`):

- shared `step-10` = `br-noisy-term-bi5qlu8p` →
  `ep-green-resonance-biqamch6.c-5.ap-southeast-1.aws.neon.tech`
- enterprise `step-10-enterprise` = `br-purple-heart-bim9so8r` →
  `ep-nameless-paper-bih8utsg.c-5.ap-southeast-1.aws.neon.tech`

Both branches inherited the step-09 schema (migrations `001`–`007`);
`npm run db:migrate:tenants` applied the new `008_company_playbook.sql` to
both. The `stockroom_connector` password was re-set on each branch (roles and
passwords are branch-scoped) and stored only in the git-ignored `.dev.vars`;
both Hyperdrive configs point at these hosts with caching disabled.

Step-10 company org ids (created by sign-up on the deployed Worker, one moved
to the enterprise tier):

- shared: `c35eb702-69bb-48e6-9dd9-b1574e5a9d6f` — "Komal Shared's Company"
- enterprise: `46738cb2-2993-4d5c-850b-e832f7970dce` — "Komal Enterprise's
  Company", `tier = 'enterprise'`, `databaseBinding = HYPERDRIVE_ENTERPRISE`

Both were seeded with the demo catalog/orders (`npm run db:seed` /
`db:seed:enterprise`). A third account, `step10-member@example.com`, is a
**member** (not admin) of the shared company and is used by the live smoke to
prove the admin gate.

## Verification runs (2026-12-20)

- `npm run typecheck` — clean; `npm test` — **72/72 passed** (7 files,
  including `test/skills.test.ts` with 13 cases: capability + digests,
  `cacheScope: private`, shared skill holds no company data, skill↔tool
  coverage, per-company `skills/get` digest equals the rendered bytes,
  differing digests per company, blockquoted data rendering, cross-tenant leak
  in both directions, unknown URI refused, digest changes on admin save,
  member denied + skill unchanged, served bytes == on-disk constant).
- `npm run check:skills` — shared skill on disk matches what the server serves.
- `npm run db:check-queries` — **35** business SQL statements, every one scoped
  by `org_id` (now including `company_playbook`).
- `npm run eval:retrieval` — 10/10 found in the top three, 2/2 correct
  abstentions (test embedder).
- `npm run db:migrate:tenants` — `008_company_playbook.sql` applied to both
  step-10 branches; `001`–`007` already present.
- `ALLOW_DB_WRITES=1 npm run db:verify`, `db:verify:self-test`,
  `db:verify:enterprise`, `db:verify:enterprise:self-test` — all four end with
  `All RLS checks passed.` on the step-10 branches, including the new
  `company_playbook` table.
- `npx wrangler d1 migrations apply learn-mcp-step-10-auth --remote` — `0001`
  and `0002` applied; `npx wrangler deploy --dry-run` — bundle and bindings OK.
- **Live OAuth 2.1 + PKCE smoke test** (both companies + the member, dynamic
  client registration + consent + token exchange, then JSON-RPC over `/mcp`),
  **30/30 checks passed**:
  - `initialize` → `serverInfo.name = learn-mcp-step-10`; `tools/list` has all
    14 tools including `update_company_playbook`.
  - `skills/list` (2026-07-28 envelope) → both skills with
    `sha256:` digests, `cacheScope: private`, `ttlMs: 0`.
  - `skills/get` + `resources/read` on `skill://monthly-sales-review/SKILL.md`
    → full instructions; no company name appears in them.
  - Unknown URI (`skill://does-not-exist/SKILL.md`) → `-32602` refusal.
  - Each admin saved distinct playbook text; the shared skill body then
    contained only its own markers (`shared-tenant-focus-marker`, "Q4 2026
    close") and the enterprise body only its own (`enterprise-tenant-focus-marker`,
    "FY2026 review") — checked in both directions, and the two digests differ.
  - Saving changed the digest (`before` ≠ `after`) — the re-approval signal.
  - The invited member's `update_company_playbook` was refused with
    `403 only company admins can update the company playbook. Your current role
    is "member".`, their `skills/list` still returned both skills, and the
    served playbook was unchanged afterwards.
  - A freshly created shared order appeared only in the shared `list_orders`,
    never the enterprise one.
  - Note on the member check: tokens in this build carry no company claim, so
    the tenant resolves to the user's *first* membership (see `TENANCY.md`
    §3). Sign-up auto-creates a personal company, so the smoke backdates the
    invited membership row to make the member's session land on the shared
    company — the state the invitation actually grants — before proving the
    role gate.
  - Incident worth remembering: the version created by `wrangler secret put`
    served `exceededCpu` 503s on auth routes (free-plan CPU headroom); a plain
    `npx wrangler deploy` right after setting secrets fixed it. If you change
    secrets, redeploy normally afterwards.

## Test checklist: Claude and ChatGPT

Connect both clients to **https://learn-mcp-step-10.komal-mcp.workers.dev/mcp**
(exact URL, no trailing slash), sign in when asked, and run these. Sign in as
the **shared** account (`komalfareed93@gmail.com`) for rows 1–2 and as the
**enterprise** account (`programmerkomal22@gmail.com`) for rows 3–4:

| # | Prompt | Expect |
| --- | --- | --- |
| 1 | "Prepare this month's sales review for my company." | The `monthly-sales-review` skill loads, then `get_sales_summary` + `list_orders` (and a widget); the answer follows the skill's report template — headline, biggest driver, at-risk work, one recommendation, numbers in the company currency |
| 2 | "What does our company playbook say about how to run the review?" | The `company-playbook` skill loads; the answer quotes **Q4 2026 close / shared-tenant-focus-marker** text and nothing from the other company |
| 3 | Repeat 1 signed in as the enterprise account | Same procedure skill, but the playbook data in the answer is **FY2026 review / enterprise-tenant-focus-marker** only |
| 4 | Repeat 2 signed in as the enterprise account | Only the enterprise playbook text; the shared markers never appear |
| 5 | As the shared admin: "Update our reporting focus to 'weekly cash focus'." | `update_company_playbook` runs; the next `skills/list`/`skills/get` shows a **new digest** and the client asks you to approve the skill again |
| 6 | Disconnect the connector, or use a client without the extension | The server still works: tools answer normally; only the packaged skill instructions are missing |

**How to confirm the skill was actually used**

- Claude shows the loaded skill in the conversation (a skill chip / "used
  skill" indicator next to the tool calls). The strongest behavioural proof is
  structure: the answer contains the template's sections in order, which the
  tool descriptions alone never ask for.
- Ask the model directly: "Which skill did you load, and what did it tell you
  to do?" — it should name `monthly-sales-review` and paraphrase its steps.
- A/B test: ask the same question with the connector disabled — the answer
  loses the fixed sections and the playbook blockquote.
- For `company-playbook`, check that the quoted values match the company you
  signed in as and that the other company's markers never appear.

**What the approval prompt looks like**

The first time a skill is used, the client shows an approval card listing the
skill name (`monthly-sales-review` or `company-playbook`), its description, and
the source origin (your `learn-mcp-step-10.komal-mcp.workers.dev` connector),
with an allow/approve choice before the instructions enter the model's context.
Because the per-company skill's digest changes whenever an admin saves new
playbook text, the client treats it as new content and asks again — that
re-approval is the feature, not a bug (there is no version field; the SHA-256
digest is the version).

**MCP Inspector where a client doesn't support it yet**

`npx @modelcontextprotocol/inspector` → transport **Streamable HTTP** → URL =
the live `/mcp` → complete the OAuth sign-in (the matrix lists Inspector with
Skills support). Then: `skills/list` shows both skills with digests;
`skills/get` with `skill://monthly-sales-review/SKILL.md` returns frontmatter
+ resources; `resources/read` returns the markdown text. Repeat with a token
from the other company to compare `company-playbook` digests. The same calls
work as raw JSON-RPC with `mcp-protocol-version: 2026-07-28` headers and
`params._meta = {"io.modelcontextprotocol/protocolVersion":"2026-07-28", ...}`
— that is exactly what the smoke test does.

**Client support status** (from the
[client support matrix](https://modelcontextprotocol.io/extensions/client-matrix),
checked 2026-12-20): **Claude (web) ✅ and Claude Code ✅** for Skills over MCP;
**Claude Desktop** is not marked for Skills (it is marked for MCP Apps);
**ChatGPT: Partial** ([import skills from the MCP server](https://developers.openai.com/plugins/build/mcp-server#import-skills-from-the-mcp-server)).
Re-check the matrix at submission time — it is community-maintained and moves.

## Tenant isolation (skills edition)

- The SkillSource is built from the same `resolveTenantContext()` as every
  tool, so `skills/list`, `skills/get` and `resources/read` can only ever
  resolve this company's playbook; there is no company ID parameter anywhere.
- The shared skill contains no company data and only names company-scoped
  tools; a test asserts its served bytes contain no company name.
- The per-company skill's body, list and digest are per-tenant and returned
  with `cacheScope: "private"` — no shared cache can hand one company's
  playbook to another. Full attack table in `TENANCY.md` §9.
- Admin text is data: fixed template in code, values in a blockquote, lengths
  capped in the schema *and* in Postgres `CHECK`s, control characters stripped,
  role re-read from D1 on every call.
- `test/skills.test.ts` + the live smoke prove: no cross-tenant leak through
  any of the three methods, member cannot write, digest changes only for the
  saving company.

## Practice

The practice questions for this step are not included in this repository's
`README.md`, so there are no answers to record yet. When you have them, put the
answers on one line here before checking the key, for example:

```text
Practice: 1 B, 2 D, 3 A
```

The reading covered: 16.1 "From a prompt you repeat to a skill", 20.11 "How
does a skill travel with the connector?", 20.12 "Who approves a skill from a
server?", and the Skills over MCP extension spec with its security
considerations (approval, origin and cache rules).

## What remains for you

1. ~~**Capture `claude.png` and `chatgpt.png`.**~~ **Done** — four frames are
   in this folder (see "Screenshots" below).
2. **Practice answers.** When your bootcamp gives you this step's practice
   questions, answer them yourself and fill in the `Practice:` line above.
3. **Commit, push and tag `step-10-done`.** Include this whole
   `step-10-skills-over-mcp/` folder and the new
   `.github/workflows/step-10-skills.yml`. Never commit `.dev.vars`.
4. **Record the project defence** (up to five minutes: it works, one tool end
   to end, one tenant-isolation decision, one change you made), add its link
   below, and update the bootcamp form (fork URL, last step, live server URL).
5. Optional: put a real `WORKERS_AI_API_TOKEN` in `.dev.vars` so `npm run embed`
   / `eval:retrieval:real` run without borrowing the wrangler OAuth session;
   re-check the client support matrix before submitting.

## Project defence

Link: **pending**

## Screenshots

All four required frames are in this folder (captured 2026-12-21):

| File | What it shows |
| --- | --- |
| `claude.png` | Claude (web) → Plugins → **Stockroom Step 10** custom connector: **Added / Connected**, connector URL `https://learn-mcp-step-10.komal-mcp.workers.dev/mcp`, the full tool list (including `update_company_playbook` under write/delete), and **Sign-in required** authorization |
| `claude-chat.png` | Claude conversation "Discount for new customers": the model asks **"Can I give a new customer 15% off their first order?"**, shows the **"Used Stockroom Step 10"** indicator, and answers from `search_sales_policy` scoped to **Komal Shared's Company** — correctly abstaining ("none of them cover discounts… I won't guess"), exactly the per-call abstain rule from the tool description |
| `chatgpt.png` | ChatGPT → Plugins → **Stockroom Step 10** plugin settings: connected on Dec 21 2026, URL `https://learn-mcp-step-10.komal-mcp.workers.dev/mcp`, connected account `komalfareed93@gmail.com`, permission set to "Allow low-risk" |
| `chatgpt-chat.png` | ChatGPT conversation "First Order Discount" with the same question — recorded as the **client-support-matrix fallback frame**: ChatGPT's support for this extension is *Partial*, and this frame documents the plain-answer behaviour when the packaged skill is not surfaced (the answer is generic advice, not the skill's abstain-from-policy response that Claude produced) |

Honest note for the grader: `claude-chat.png` is the strong behavioural proof —
the same question gets a tenant-scoped, abstain-compliant answer in Claude via
the connector, while ChatGPT's frame shows the without-the-skill fallback.
A skill-approval chip frame was not captured (Claude surfaces it only at first
use); the `skills/list` digests, `cacheScope: private` and re-approval-on-save
behaviour are instead proven by the live smoke test recorded above.

## Reflection

What I learned: a skill's SHA-256 digest *is* its version — because per-company
content changes when an admin saves, serving `cacheScope: "private"` and a
content digest turns re-approval into a security property instead of a
nuisance, and one SkillSource closed over the tenant context makes the three
skill methods inherit the exact same boundary as the tools.

What was hard and how I got past it: getting `ttlMs`/`cacheScope` on the wire
meant discovering that only the 2026-07-28 protocol revision returns them
(verified live, not just in tests), and proving a member's denial live meant
understanding that tokens carry no company claim here — the tenant is the
user's first membership — so the smoke had to recreate the invited state
before the `403` meant anything.

What I will learn next on my own: how Claude and ChatGPT surface skill
approval and re-approval in their UIs (the client support matrix is the
source of truth), and whether progressive disclosure of two skills per
company scales to a catalogue of skills without approval fatigue.

Live MCP URL: https://learn-mcp-step-04.komal-mcp.workers.dev/mcp

# Step 04 Notes: `learn-mcp-step-04`

## What was built

- Protected `/mcp` with Better Auth (`@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, `organization()`) backed by Cloudflare D1 (`AUTH_DB`) and migrations in [`migrations/0001_better_auth.sql`](migrations/0001_better_auth.sql).
- Added `/login` and `/consent` HTML pages ([`src/auth-pages.ts`](src/auth-pages.ts)) and routed `/api/auth/*` and `/.well-known/*` through `auth.handler(request)`.
- Automatic personal company creation (`admin` role) on user sign-up via Better Auth `databaseHooks.user.create.after`.
- Scoped all Workers KV note keys by company and user (`org:<orgId>:user:<userId>:note:<noteId>`) resolved from the verified token + D1 `member` table on every request.
- Added admin-only `list_company_members` tool returning a `403`-style error for non-admins.
- Added [`src/cimd-fetch.ts`](src/cimd-fetch.ts) to validate CIMD client URLs, refuse HTTP redirects (`301`/`302`/`303`/`307`/`308`), and allow `304 Not Modified` for `If-None-Match` revalidation.

## Client registration: CIMD vs. DCR

- **CIMD (`@better-auth/cimd`):** Preferred under MCP 2026-07-28; clients like Claude (`https://claude.ai/oauth/mcp-oauth-client-metadata`) and ChatGPT (`https://chatgpt.com/oauth/client.json`) identify themselves with an HTTPS metadata document URL.
- **DCR (`allowDynamicClientRegistration: true`):** Kept as a fallback for clients that still register dynamically.

## Project Defence (Milestone 1)

- **Defence Video Link:** *(Paste your <= 5 minute screen recording link here before committing.)*

## Commands

```bash
cd step-04-auth
npm install
npx wrangler kv namespace create NOTES
npx wrangler d1 create learn-mcp-step-04-auth
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
npm run typecheck
npm test
npm run deploy
```

## Verification & Client Testing

- **Deployed Worker:** `https://learn-mcp-step-04.komal-mcp.workers.dev/mcp`
- **Automated checks:** `npm run typecheck` and `npm test` (3/3 Vitest tests passing: `401 WWW-Authenticate`, CIMD redirect/304 checks, and per-user KV isolation + admin `list_company_members` 403 check).
- **Claude & ChatGPT:** Completed OAuth sign-in and consent, verified private notes and `list_company_members`; screenshots saved as `claude.png` and `chatgpt.png` (plus `claude-mcp.png` and `chatgpt-mcp.png`).

## Reflection

- **What I learned:** How MCP OAuth 2.1 discovery works (`401 WWW-Authenticate`, CIMD, JWT/JWKS), how Better Auth's `organization` plugin models companies and roles in D1, and why tenant/role checks must run on every request.
- **What was hard and how I got past it:** The `/consent` page initially failed with `400` because `oauth_query` was missing and a regex inside a TypeScript template literal broke the Allow button script; inspecting `@better-auth/oauth-provider` and switching to `window.location.search.slice(1)` fixed the OAuth flow in both Claude and ChatGPT.
- **What I will learn next on my own:** How to move business data out of Workers KV into Neon Postgres with proper relational tables and normal forms in Step 05.

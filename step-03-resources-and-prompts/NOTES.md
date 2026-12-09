Live MCP URL: https://learn-mcp-step-03.komal-mcp.workers.dev/mcp

# Step 03 Notes: `learn-mcp-step-03`

## What was built

- Added **Resources** (`note://{id}` template, `resources/list`, `resources/read`) so each Stockroom account note in Workers KV can be attached directly to a chat.
- Added `mcpHandler.notify.resourcesChanged()` in `create_note` and `delete_note` so clients with an open `subscriptions/listen` stream on the same handler receive `notifications/resources/list_changed`.
- Added one **Prompt** (`summarize_notes`) with an optional `tag` argument (`sales`, `follow-up`, `pricing`, `general`).
- Kept all four Step 02 tools (`list_notes`, `get_note`, `create_note`, `delete_note`) so the same data works across all clients regardless of how they surface resources or prompts.

## Why notifications only reach the same handler

`createMcpHandler` uses an in-process `ServerEventBus` by default, so `mcpHandler.notify.resourcesChanged()` reaches clients holding an open `subscriptions/listen` stream on that same Worker isolate. That is fine for this step because notes are also listed dynamically on `resources/list` and via `list_notes` (cross-isolate pub/sub or Durable Objects are covered later).

## Why MCP prompts are rarely used vs. Skills over MCP (Step 10)

- **Prompts (Step 3):** User-controlled slash templates (`prompts/get`) that a person must manually pick from a menu; client UI support varies.
- **Skills over MCP (Step 10):** Model-loaded `skill://` resources that the model discovers and reads automatically when a task needs that procedure, working consistently across clients without requiring the user to remember a slash command.

## Primitive review: Tool, Resource, or Prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note`, `delete_note` | **Tool** | Mutate state in KV; model-controlled with safety annotations. |
| `list_notes`, `get_note` | **Tool** | Model-controlled search/pagination/lookup needed when the user asks questions in chat. |
| `note://{id}` | **Resource** | Read-only data at a stable URI that the user or host app chooses to attach. |
| `summarize_notes` | **Prompt** | User-picked repeatable workflow template (candidate to evolve into a Skill in Step 10). |

## Commands

```bash
cd step-03-resources-and-prompts
npm install
npx wrangler kv namespace create NOTES   # paste the returned id into wrangler.jsonc
npm run typecheck
npm test
npm run dev
npm run deploy
```

## Verification & Client Testing

- **Deployed Worker:** `https://learn-mcp-step-03.komal-mcp.workers.dev/mcp`
- **Automated checks:** `npm run typecheck` and `npm test` (2/2 Vitest tests passing for `note://{id}` resources and `summarize_notes` prompt).
- **Claude & ChatGPT:** Connected the live `/mcp` URL and verified attaching `note://{id}` resources and running `summarize_notes`; screenshots saved as `claude.png` and `chatgpt.png` (plus detailed resource/prompt screenshots).

## Reflection

- **What I learned:** The difference between Tools (model-controlled), Resources (app/user-controlled), and Prompts (user-controlled), and how `ResourceTemplate` + `notify.resourcesChanged()` work in MCP SDK v2.
- **What was hard and how I got past it:** Checking how Claude and ChatGPT surface resources and prompts differently in their UIs; testing both clients alongside the MCP tools confirmed that keeping tools as a fallback guarantees portability.
- **What I will learn next on my own:** How OAuth authorization, organizations, and user roles work with Better Auth and Cloudflare D1 in Step 04.

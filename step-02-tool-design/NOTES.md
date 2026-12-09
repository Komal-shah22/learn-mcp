Live MCP URL: https://learn-mcp-step-02.komal-mcp.workers.dev/mcp

# Step 02 Notes: `learn-mcp-step-02`

## What was built

- Refactored the Step 01 server into a Stockroom account notes MCP server (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV (`NOTES` binding).
- Added strict Zod schemas (enums, length limits, defaults, field descriptions), structured outputs (`structuredContent` + short text summaries), safety annotations (`readOnlyHint`, `destructiveHint`), and recoverable `isError` responses.
- Framed returned note content as user-entered data (not instructions) to defend against indirect prompt injection.
- Added [`src/bad-tool-example.ts`](src/bad-tool-example.ts) and [`COMPARISON.md`](COMPARISON.md) contrasting a poorly designed tool (`do_note`) against the production notes toolset.

## Why Workers KV instead of module memory

Cloudflare Workers may run multiple isolates across requests and regions. Any data stored in a module-level `Map` or variable disappears or diverges across isolates, whereas Workers KV (`env.NOTES`) is a shared key-value store readable by every copy of the Worker.

## Commands

Run all commands from `step-02-tool-design/`:

```bash
npm install
npx wrangler kv namespace create NOTES   # paste the returned id into wrangler.jsonc
npm run typecheck
npm test
npm run dev
npm run deploy
```

## Verification & Client Testing

- **Deployed Worker:** `https://learn-mcp-step-02.komal-mcp.workers.dev/mcp`
- **Automated checks:** `npm run typecheck` and `npm test` (3/3 Vitest tests passing against Workers KV).
- **Claude & ChatGPT:** Connected the live `/mcp` URL and verified tool selection (`create_note`, `list_notes`, `get_note`, `delete_note`); screenshots saved as `claude.png` and `chatgpt.png` (plus `claude-chat.png` and `chatgpt-chat.png`).

## Reflection

- **What I learned:** How tool names, descriptions, tight Zod schemas, annotations, and structured outputs guide model tool selection, and why Workers KV is needed for state across stateless isolates.
- **What was hard and how I got past it:** Setting up the Workers KV namespace binding and updating `wrangler.jsonc` before deploying; creating the namespace with `wrangler kv namespace create NOTES` and testing both locally and in Claude/ChatGPT resolved it.
- **What I will learn next on my own:** How MCP Resources and Prompts work alongside Tools in Step 03.

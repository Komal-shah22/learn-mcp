Live MCP URL: https://learn-mcp-step-01.komal-mcp.workers.dev/mcp

# Step 01 Notes: `learn-mcp-step-01`

## What was built

- Minimal stateless remote MCP server on Cloudflare Workers using `createMcpHandler` (`agents/mcp/server`) and `McpServer` (`@modelcontextprotocol/server` v2).
- Exposed `/mcp` over Streamable HTTP (plus `/` health/info JSON).
- Two read-only tools:
  - `greet` — takes a required `name` string and returns a greeting.
  - `get_time` — takes an optional IANA `timezone` string (defaults to `UTC`) and returns the formatted time, or a clear `isError` message for invalid timezones.

## Why `createServer()` runs per request

`createMcpHandler(createServer)` creates the HTTP handler once at module scope, and calls `createServer()` on every incoming request to build a fresh `McpServer`. If a single `McpServer` instance were shared at module scope across concurrent requests, request/transport state could collide or leak between callers.

## Commands

Run all commands from `step-01-hello-world/`:

```bash
npm install
npm run typecheck   # generates worker-configuration.d.ts and runs tsc --noEmit
npm test            # runs Vitest in the Workers runtime (includes 20 concurrent greet calls)
npm run dev         # starts local server at http://localhost:8787/mcp
npm run deploy      # deploys to Cloudflare Workers (after npx wrangler login)
```

## Local inspection with MCP Inspector

In one terminal:
```bash
npm run dev
```

In another terminal:
```bash
npx @modelcontextprotocol/inspector
```
Connect using **Streamable HTTP** to `http://localhost:8787/mcp`, list tools, and call `greet` and `get_time`.

## Verification & Client Testing

- **Deployed Worker:** `https://learn-mcp-step-01.komal-mcp.workers.dev/mcp`
- **Automated checks:** `npm run typecheck` and `npm test` (3/3 Vitest tests passing, including 20 concurrent `greet` calls).
- **MCP Inspector:** Tested locally at `http://localhost:8787/mcp` over Streamable HTTP (`greet` and `get_time`).
- **Claude & ChatGPT:** Connected the live `/mcp` URL and verified `greet` tool calls (screenshots saved in this folder).

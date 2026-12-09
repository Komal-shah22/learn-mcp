# Good vs. Bad MCP Tool Design

This comparison contrasts [`src/bad-tool-example.ts`](src/bad-tool-example.ts) with the production notes toolset in [`src/index.ts`](src/index.ts).

| Dimension | Bad (`do_note`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) |
| --- | --- | --- |
| **Naming & granularity** | One vague `do_note` tool with a `mode` string. Search-on-demand clients miss it, and reads share a tool with deletes. | Four focused verbs matching user intent (`list_notes`, `get_note`, `create_note`, `delete_note`). |
| **Descriptions** | Empty `""` description. The model has to guess parameters and when to call it. | Clear descriptions explaining purpose, when to call, and how tools relate (e.g. call `list_notes` before `get_note`). |
| **Input schema** | `mode: z.string().optional()`, `data: z.any().optional()` — accepts invalid modes and unbounded strings. | Strict Zod schemas with `min`/`max` lengths, `enum` for `category` and `sort`, sensible defaults, and `.describe()` on every field. |
| **Annotations** | None. The host cannot distinguish safe reads from permanent deletes. | `readOnlyHint: true` on `list_notes` / `get_note`; `destructiveHint: true` on `delete_note` so hosts can prompt for confirmation. |
| **Output & errors** | Unstructured string `"ok: ..."` and thrown `Error("ERR_BAD_MODE")`. | Both human-readable `content` and machine-readable `structuredContent`, plus recoverable `isError: true` messages telling the model what to do next. |

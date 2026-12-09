import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately badly designed tool example for Step 02 comparison.
 * Do NOT register this on the production server — see COMPARISON.md.
 */
export function registerBadToolExample(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      // Problem 1: No description — the model has to guess what this tool does and when to use it.
      description: "",
      // Problem 2: Loose, untyped schema with no enums, length limits, or field descriptions.
      inputSchema: {
        mode: z.string().optional(),
        data: z.any().optional(),
      },
      // Problem 3: Missing annotations — the host cannot tell reads from destructive deletes.
    },
    async ({ mode, data }) => {
      // Problem 4: Opaque error / throwing instead of a recoverable isError message.
      if (!mode) {
        throw new Error("ERR_BAD_MODE");
      }

      // Problem 5: Unstructured plain text only, no structuredContent for downstream UI or callers.
      return {
        content: [{ type: "text", text: `ok: ${mode} ${JSON.stringify(data)}` }],
      };
    }
  );
}

import {
  assertEmbeddings,
  EMBEDDING_MODEL,
  type Embedder,
} from "../src/embedding";

/**
 * The Node-side embedder for `npm run embed` and `npm run eval:retrieval`.
 *
 * A Worker gets the model through the `AI` binding; a script running on your
 * machine cannot, so it calls the same model over the Workers AI REST API. The
 * model name is shared with the Worker, which is what keeps stored passages and
 * live questions in one vector space.
 *
 * The token is read from WORKERS_AI_API_TOKEN, never CLOUDFLARE_API_TOKEN:
 * Wrangler uses the latter for deploys, and a script should not borrow (or
 * accidentally rotate) that credential.
 */
export function createRestEmbedder(
  accountId: string,
  apiToken: string,
  batchSize = 20
): Embedder {
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      const vectors: number[][] = [];

      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const response = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ text: batch }),
          }
        );

        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).slice(0, 300);
          throw new Error(
            `Workers AI embeddings request failed with HTTP ${response.status}. ${detail}`
          );
        }

        const payload = (await response.json()) as {
          success?: boolean;
          result?: { data?: unknown };
          data?: unknown;
          errors?: unknown;
        };
        const data = payload.result?.data ?? payload.data;
        vectors.push(...assertEmbeddings(data, batch.length));
      }

      return vectors;
    },
  };
}

import type { TenantRunner } from "./db";
import {
  EmbeddingError,
  toVectorLiteral,
  type Embedder,
} from "./embedding";
import { ForbiddenError } from "./errors";
import {
  abstainMessage,
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_PASSAGES,
  PolicyDocumentError,
  splitPolicyPassages,
  type ScoredPassage,
} from "./retrieval-core";
import {
  POLICY_DOCUMENT_UPSERT_SQL,
  POLICY_PASSAGE_DELETE_SQL,
  POLICY_PASSAGE_INSERT_SQL,
  POLICY_SEARCH_SQL,
  PRODUCT_SEARCH_SQL,
} from "./retrieval-queries";
import { isAdminRole, type TenantContext } from "./tenant";

/**
 * The lowest cosine similarity a passage may have and still be offered as an
 * answer. Tuned on the fixed question set (`evals/retrieval.json`): a real
 * question matches its rule around 0.55-0.8, an off-topic question sits near
 * 0.3-0.45. The value is recorded in NOTES.md.
 */
export const DEFAULT_MIN_SIMILARITY = 0.5;

/** The test embedder lives in a different, lexical space, so CI uses its own. */
export const TEST_MIN_SIMILARITY = 0.2;

export interface PolicySearchResult {
  abstained: boolean;
  threshold: number;
  model: string;
  passages: ScoredPassage[];
}

export interface ProductMatch {
  productId: string;
  name: string;
  description: string;
  similarity: number;
}

export interface FindProductsResult {
  threshold: number;
  model: string;
  matches: ProductMatch[];
}

export interface AddPolicyDocumentInput {
  documentId: string;
  title: string;
  content: string;
}

export interface RetrievalService {
  readonly model: string;
  searchPolicy(
    ctx: TenantContext,
    query: string,
    limit?: number
  ): Promise<PolicySearchResult>;
  findProducts(
    ctx: TenantContext,
    query: string,
    limit?: number
  ): Promise<FindProductsResult>;
  addPolicyDocument(
    ctx: TenantContext,
    input: AddPolicyDocumentInput
  ): Promise<{ documentId: string; title: string; passageCount: number }>;
}

const DOCUMENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

interface PassageRow {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number | string;
}

interface ProductRow {
  productId: string;
  name: string;
  description: string;
  similarity: number | string;
}

async function embedInBatches(
  embedder: Embedder,
  texts: string[],
  batchSize = 16
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const batchVectors = await embedder.embed(batch);
    if (batchVectors.length !== batch.length) {
      throw new EmbeddingError(
        `Embedding model returned ${batchVectors.length} vector(s) for a batch of ${batch.length}.`
      );
    }
    vectors.push(...batchVectors);
  }
  return vectors;
}

export function createRetrievalService(
  runner: TenantRunner,
  embedder: Embedder,
  options: { minSimilarity?: number } = {}
): RetrievalService {
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;

  return {
    model: embedder.model,

    async searchPolicy(ctx, query, limit = 3) {
      const [queryVector] = await embedder.embed([query]);
      if (!queryVector) {
        throw new EmbeddingError("The embedding model returned no vector.");
      }

      const rows = await runner(ctx, (db) =>
        db
          .query<PassageRow>(POLICY_SEARCH_SQL, [
            ctx.orgId,
            toVectorLiteral(queryVector),
            limit,
          ])
          .then((result) => result.rows)
      );

      const passages = rows
        .map((row) => ({
          documentId: row.documentId,
          title: row.title,
          line: Number(row.line),
          content: row.content,
          similarity: Number(row.similarity),
        }))
        .filter((passage) => passage.similarity >= minSimilarity);

      return {
        abstained: passages.length === 0,
        threshold: minSimilarity,
        model: embedder.model,
        passages,
      };
    },

    async findProducts(ctx, query, limit = 3) {
      const [queryVector] = await embedder.embed([query]);
      if (!queryVector) {
        throw new EmbeddingError("The embedding model returned no vector.");
      }

      const rows = await runner(ctx, (db) =>
        db
          .query<ProductRow>(PRODUCT_SEARCH_SQL, [
            ctx.orgId,
            toVectorLiteral(queryVector),
            limit,
          ])
          .then((result) => result.rows)
      );

      const matches = rows
        .map((row) => ({
          productId: row.productId,
          name: row.name,
          description: row.description,
          similarity: Number(row.similarity),
        }))
        .filter((match) => match.similarity >= minSimilarity);

      return { threshold: minSimilarity, model: embedder.model, matches };
    },

    async addPolicyDocument(ctx, input) {
      if (!isAdminRole(ctx.role)) {
        throw new ForbiddenError(
          `Forbidden (403): only company admins can add policy documents. Your current role is "${ctx.role}".`
        );
      }

      const documentId = input.documentId.trim().toLowerCase();
      const title = input.title.trim();
      const content = input.content.replace(/\r\n?/g, "\n").replace(/\s+$/, "");

      if (!DOCUMENT_ID_PATTERN.test(documentId)) {
        throw new PolicyDocumentError(
          "documentId must be a lowercase slug such as 'discounts' (letters, numbers, dot, dash, underscore)."
        );
      }
      if (title.length === 0 || title.length > 200) {
        throw new PolicyDocumentError("title must be between 1 and 200 characters.");
      }
      if (content.length === 0) {
        throw new PolicyDocumentError("content must not be empty.");
      }
      if (content.length > MAX_POLICY_DOCUMENT_CHARS) {
        throw new PolicyDocumentError(
          `The document is ${content.length} characters; the limit is ${MAX_POLICY_DOCUMENT_CHARS}. Split it into smaller documents.`
        );
      }

      const passages = splitPolicyPassages(content);
      if (passages.length === 0) {
        throw new PolicyDocumentError(
          "The document contains no rule lines. Put each rule on its own line."
        );
      }
      if (passages.length > MAX_POLICY_PASSAGES) {
        throw new PolicyDocumentError(
          `The document has ${passages.length} rule lines; the limit is ${MAX_POLICY_PASSAGES}.`
        );
      }

      const vectors = await embedInBatches(
        embedder,
        passages.map((passage) => passage.content)
      );

      await runner(ctx, async (db) => {
        await db.query(POLICY_DOCUMENT_UPSERT_SQL, [
          ctx.orgId,
          documentId,
          title,
          ctx.userId,
        ]);
        // Replace the previous version in the same transaction.
        await db.query(POLICY_PASSAGE_DELETE_SQL, [ctx.orgId, documentId]);

        for (let index = 0; index < passages.length; index++) {
          const passage = passages[index];
          await db.query(POLICY_PASSAGE_INSERT_SQL, [
            ctx.orgId,
            documentId,
            passage.line,
            passage.content,
            toVectorLiteral(vectors[index]),
          ]);
        }
      });

      return { documentId, title, passageCount: passages.length };
    },
  };
}

export { abstainMessage };

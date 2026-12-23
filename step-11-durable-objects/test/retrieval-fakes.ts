import type { TenantDb, TenantRunner } from "../src/db";
import { parseVectorLiteral, type Embedder } from "../src/embedding";
import { cosineSimilarity, passageKey } from "../src/retrieval-core";
import {
  POLICY_DOCUMENT_UPSERT_SQL,
  POLICY_PASSAGE_DELETE_SQL,
  POLICY_PASSAGE_INSERT_SQL,
  POLICY_SEARCH_SQL,
  PRODUCT_SEARCH_SQL,
} from "../src/retrieval-queries";
import type { TenantContext } from "../src/tenant";

/**
 * In-memory policy and product search used only by tests.
 *
 * Buckets are keyed by ${tier}:${orgId} exactly like the sales fakes, and the
 * runner only ever hands a callback its own bucket. That is the same guarantee
 * FORCE ROW LEVEL SECURITY gives in Postgres: even a query whose org_id
 * predicate was removed sees only the session tenant's passages.
 */

interface FakeDocument {
  title: string;
  updatedBy: string;
}

interface FakePassage {
  documentId: string;
  title: string;
  line: number;
  content: string;
  embedding: number[];
}

interface FakeProduct {
  productId: string;
  name: string;
  description: string;
  embedding: number[];
}

interface Bucket {
  documents: Map<string, FakeDocument>;
  passages: FakePassage[];
  products: FakeProduct[];
}

function bucketKey(ctx: TenantContext): string {
  return `${ctx.tier}:${ctx.orgId}`;
}

export class FakeRetrievalStore {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly embedder: Embedder) {}

  private bucket(ctx: TenantContext): Bucket {
    const key = bucketKey(ctx);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { documents: new Map(), passages: [], products: [] };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  async addProduct(
    ctx: TenantContext,
    productId: string,
    name: string,
    description: string
  ): Promise<void> {
    const [embedding] = await this.embedder.embed([description]);
    this.bucket(ctx).products.push({ productId, name, description, embedding });
  }

  /** Seeds a document without going through the admin tool. */
  async addPolicyDocument(
    ctx: TenantContext,
    documentId: string,
    title: string,
    rules: string[]
  ): Promise<void> {
    const bucket = this.bucket(ctx);
    bucket.documents.set(documentId, { title, updatedBy: ctx.userId });
    bucket.passages = bucket.passages.filter(
      (passage) => passage.documentId !== documentId
    );
    const vectors = await this.embedder.embed(rules);
    rules.forEach((content, index) => {
      bucket.passages.push({
        documentId,
        title,
        line: index + 1,
        content,
        embedding: vectors[index],
      });
    });
  }

  /** Test-only RLS model: a query with no org_id predicate still sees one tenant. */
  allPassagesFor(ctx: TenantContext): FakePassage[] {
    return [...this.bucket(ctx).passages];
  }

  readonly runner: TenantRunner = async <T>(
    ctx: TenantContext,
    fn: (db: TenantDb) => Promise<T>
  ): Promise<T> => {
    const bucket = this.bucket(ctx);
    const snapshot = {
      documents: new Map(bucket.documents),
      passages: [...bucket.passages],
      products: [...bucket.products],
    };

    const db: TenantDb = {
      query: async <R>(sql: string, params: readonly unknown[] = []) => {
        const rows = this.run(ctx, bucket, sql, params) as R[];
        return { rows, rowCount: rows.length };
      },
    };

    try {
      return await fn(db);
    } catch (err) {
      // One transaction: a failure leaves the previous version in place.
      bucket.documents = snapshot.documents;
      bucket.passages = snapshot.passages;
      bucket.products = snapshot.products;
      throw err;
    }
  };

  private run(
    ctx: TenantContext,
    bucket: Bucket,
    sql: string,
    params: readonly unknown[]
  ): unknown[] {
    if (sql === POLICY_SEARCH_SQL) {
      const query = parseVectorLiteral(String(params[1]));
      const limit = Number(params[2]);
      return bucket.passages
        .map((passage) => ({
          documentId: passage.documentId,
          title: passage.title,
          line: passage.line,
          content: passage.content,
          similarity: cosineSimilarity(query, passage.embedding),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit);
    }

    if (sql === PRODUCT_SEARCH_SQL) {
      const query = parseVectorLiteral(String(params[1]));
      const limit = Number(params[2]);
      return bucket.products
        .map((product) => ({
          productId: product.productId,
          name: product.name,
          description: product.description,
          similarity: cosineSimilarity(query, product.embedding),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit);
    }

    if (sql === POLICY_DOCUMENT_UPSERT_SQL) {
      const documentId = String(params[1]);
      const title = String(params[2]);
      bucket.documents.set(documentId, {
        title,
        updatedBy: String(params[3]),
      });
      return [];
    }

    if (sql === POLICY_PASSAGE_DELETE_SQL) {
      const documentId = String(params[1]);
      bucket.passages = bucket.passages.filter(
        (passage) => passage.documentId !== documentId
      );
      return [];
    }

    if (sql === POLICY_PASSAGE_INSERT_SQL) {
      const documentId = String(params[1]);
      bucket.passages.push({
        documentId,
        title: bucket.documents.get(documentId)?.title ?? documentId,
        line: Number(params[2]),
        content: String(params[3]),
        embedding: parseVectorLiteral(String(params[4])),
      });
      return [];
    }

    throw new Error(
      `FakeRetrievalStore has no handler for a query from org ${ctx.orgId}.`
    );
  }
}

export function passageIdentity(passage: {
  documentId: string;
  line: number;
}): string {
  return passageKey({ ...passage, title: "", content: "" });
}

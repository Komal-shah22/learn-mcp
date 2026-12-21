/**
 * Embeddings turn text into a vector, so texts with similar meaning get similar
 * vectors. The book uses `bge-m3` on Workers AI: 1,024 dimensions, one model for
 * both the passages we store and the questions we search with.
 *
 * Mixing models is the classic bug: two vectors of the same length from
 * different models live in different spaces, so cosine distance becomes noise.
 * Stored passages and incoming questions must therefore share `EMBEDDING_MODEL`.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface Embedder {
  /** The model that produced the vectors, recorded beside every result. */
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Fails loudly on a short vector, a non-number, or the wrong count. A silent
 * mismatch here would poison the vector column and every later search.
 */
export function assertEmbeddings(
  vectors: unknown,
  expectedCount: number
): number[][] {
  if (!Array.isArray(vectors)) {
    throw new EmbeddingError("Embedding response did not contain a data array.");
  }
  // Some model responses wrap a single text's vector as a flat number array
  // instead of an array of arrays. Normalise before counting.
  const normalized =
    expectedCount === 1 &&
    vectors.length > 0 &&
    typeof vectors[0] === "number"
      ? [vectors]
      : vectors;
  if (normalized.length !== expectedCount) {
    throw new EmbeddingError(
      `Embedding model returned ${normalized.length} vector(s) for ${expectedCount} text(s).`
    );
  }

  return normalized.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const length = Array.isArray(vector) ? vector.length : "not an array";
      throw new EmbeddingError(
        `Embedding ${index} has ${length} dimension(s); ` +
          `${EMBEDDING_MODEL} must return ${EMBEDDING_DIMENSIONS}.`
      );
    }
    for (const value of vector) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new EmbeddingError(`Embedding ${index} contains a non-finite value.`);
      }
    }
    return vector as number[];
  });
}

/** The Worker's production embedder, through the `AI` binding. */
export function createWorkersAiEmbedder(ai: Ai): Embedder {
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      if (texts.length === 0) return [];
      const response = await ai.run(EMBEDDING_MODEL, { text: texts });
      const data = (response as { data?: unknown }).data;
      return assertEmbeddings(data, texts.length);
    },
  };
}

/**
 * A deterministic embedder for unit tests and CI. It needs no network and no
 * Cloudflare login, so `npm test` proves the retrieval shape on every run.
 *
 * It is a lexical embedder: the same word (after light synonym folding) lands
 * in the same buckets, so a question and a passage that share content words are
 * close. That is enough to catch routing, citation and abstention regressions;
 * the real `bge-m3` run is what proves meaning, and `npm run eval:retrieval`
 * records both numbers in NOTES.md.
 */
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could",
  "do", "does", "did", "for", "from", "had", "has", "have", "how", "i", "if",
  "in", "into", "is", "it", "its", "may", "me", "might", "must", "my", "no",
  "not", "of", "on", "or", "our", "should", "so", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "those", "to", "up", "us",
  "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
  "with", "would", "you", "your", "company", "policy", "policies",
]);

const SYNONYMS: Record<string, string> = {
  refund: "return",
  refunds: "return",
  refunded: "return",
  returning: "return",
  returned: "return",
  returns: "return",
  bought: "order",
  buy: "order",
  purchase: "order",
  purchases: "order",
  purchased: "order",
  orders: "order",
  discount: "discount",
  discounts: "discount",
  discounted: "discount",
  cheaper: "discount",
  price: "price",
  prices: "price",
  pricing: "price",
  pay: "payment",
  paid: "payment",
  paying: "payment",
  payments: "payment",
  invoice: "invoice",
  invoices: "invoice",
  billing: "invoice",
  credit: "credit",
  damaged: "damage",
  damages: "damage",
  damage: "damage",
  broken: "damage",
  cold: "cold",
  chilled: "cold",
  frozen: "cold",
  fridge: "cold",
  refrigerated: "cold",
  vaccine: "vaccine",
  vaccines: "vaccine",
  storage: "storage",
  store: "storage",
  stored: "storage",
  keep: "storage",
  keeps: "storage",
  days: "day",
  day: "day",
  weeks: "week",
  week: "week",
  opened: "open",
  unopened: "open",
  open: "open",
  qualify: "qualify",
  qualifies: "qualify",
  eligible: "qualify",
};

function canonicalToken(token: string): string {
  if (SYNONYMS[token]) return SYNONYMS[token];
  // Fold simple plurals after the synonym table so "cartons" and "carton" match.
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) {
    const singular = token.slice(0, -1);
    if (SYNONYMS[singular]) return SYNONYMS[singular];
    return singular;
  }
  return token;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9%]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !STOPWORDS.has(token))
    .map(canonicalToken);
}

/** FNV-1a, kept small and deterministic across runtimes. */
function hash32(value: string, seed: number): number {
  let hash = 0x811c9dc5 ^ seed;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function embedWithTestModel(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) return vector;

  for (const token of tokens) {
    const index = hash32(token, 0x9e3779b9) % EMBEDDING_DIMENSIONS;
    const sign = hash32(token, 0x85ebca6b) % 2 === 0 ? 1 : -1;
    vector[index] += sign;
  }

  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  }
  return vector;
}

export function createTestEmbedder(): Embedder {
  return {
    model: "test-lexical-embedder",
    async embed(texts) {
      return texts.map(embedWithTestModel);
    },
  };
}

/** The pgvector text form: "[0.1,0.2,...]", cast with $n::vector in SQL. */
export function toVectorLiteral(vector: readonly number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Refusing to store a ${vector.length}-dimension vector; expected ${EMBEDDING_DIMENSIONS}.`
    );
  }
  if (vector.some((value) => !Number.isFinite(value))) {
    throw new EmbeddingError("Refusing to store a vector with a non-finite value.");
  }
  return `[${vector.join(",")}]`;
}

/** The inverse of toVectorLiteral, for reading a vector column back as text. */
export function parseVectorLiteral(value: string): number[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new EmbeddingError("A stored vector is not in the expected [a,b] form.");
  }
  const body = trimmed.slice(1, -1);
  const vector = body.length === 0 ? [] : body.split(",").map(Number);
  if (
    vector.length !== EMBEDDING_DIMENSIONS ||
    vector.some((item) => !Number.isFinite(item))
  ) {
    throw new EmbeddingError(
      `A stored vector has ${vector.length} dimension(s); expected ${EMBEDDING_DIMENSIONS}.`
    );
  }
  return vector;
}

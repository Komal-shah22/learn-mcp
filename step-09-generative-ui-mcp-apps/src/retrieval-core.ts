/**
 * Pure retrieval pieces shared by the Worker service, the embed script and the
 * eval: splitting a document into one passage per rule, cosine similarity, and
 * the "cited or abstained" decision. Keeping these pure means the question set
 * can be measured without a database or a network.
 */

export interface PolicyPassage {
  documentId: string;
  title: string;
  line: number;
  content: string;
}

export interface ScoredPassage extends PolicyPassage {
  similarity: number;
}

export class PolicyDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyDocumentError";
  }
}

export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_PASSAGES = 200;

/**
 * One passage per rule, not per character count. A heading (`# ...`) is kept
 * for the document title but is not itself a passage. Line numbers are the
 * line numbers in the submitted document, so a citation can be checked by hand.
 */
export function splitPolicyPassages(content: string): Array<{
  line: number;
  content: string;
}> {
  const normalized = content.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const passages: Array<{ line: number; content: string }> = [];

  for (let index = 0; index < lines.length; index++) {
    const text = lines[index].trim();
    if (!text) continue;
    if (text.startsWith("#")) continue;
    passages.push({ line: index + 1, content: text });
  }

  return passages;
}

/** Cosine similarity for already-normalised or arbitrary vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new PolicyDocumentError(
      `Cannot compare vectors of different lengths (${a.length} and ${b.length}).`
    );
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function rankPassages(
  passages: readonly PolicyPassage[],
  vectors: ReadonlyMap<string, readonly number[]>,
  queryVector: readonly number[],
  limit: number
): ScoredPassage[] {
  return passages
    .map((passage) => {
      const vector = vectors.get(passageKey(passage));
      return {
        ...passage,
        similarity: vector ? cosineSimilarity(queryVector, vector) : 0,
      };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

export function passageKey(passage: PolicyPassage): string {
  return `${passage.documentId}:${passage.line}`;
}

/** The text the model sees when nothing is close enough (book lesson 19.15). */
export function abstainMessage(threshold: number): string {
  return (
    `The company's policy documents do not cover this question. ` +
    `No passage was close enough (similarity threshold ${threshold.toFixed(2)}). ` +
    `Say plainly that the policies do not cover it, suggest asking a manager, and do not guess.`
  );
}

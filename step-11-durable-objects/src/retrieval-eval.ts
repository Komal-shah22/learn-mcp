import type { ScoredPassage } from "./retrieval-core";

export type EvalCompany = "shared" | "enterprise";

export interface EvalExpectation {
  documentId: string;
  line: number;
}

export interface EvalQuestion {
  company: EvalCompany;
  question: string;
  expect: EvalExpectation | "abstain";
}

export interface EvalThreshold {
  foundInTop3: number;
  correctAbstentions: number;
}

export interface EvalFile {
  version: number;
  model: string;
  minSimilarity: { real: number; test: number };
  thresholds: { real: EvalThreshold; test: EvalThreshold };
  questions: EvalQuestion[];
}

export interface EvalOutcome {
  company: EvalCompany;
  question: string;
  expected: EvalExpectation | "abstain";
  top: Array<{ documentId: string; line: number; similarity: number }>;
  outcome: "found" | "missed" | "abstained" | "wrongly_answered";
  passed: boolean;
}

export interface EvalResult {
  threshold: number;
  foundInTop3: number;
  answerableQuestions: number;
  correctAbstentions: number;
  abstainQuestions: number;
  passed: boolean;
  outcomes: EvalOutcome[];
}

/**
 * Runs the fixed question set against a `search` function. `search` must already
 * apply the abstain threshold and return at most three passages, exactly like
 * the tool. Passages from another company can never appear here because the
 * search function is tenant-scoped in both modes.
 */
export async function runEval(options: {
  questions: EvalQuestion[];
  threshold: number;
  thresholds: EvalThreshold;
  search: (company: EvalCompany, question: string) => Promise<ScoredPassage[]>;
}): Promise<EvalResult> {
  const outcomes: EvalOutcome[] = [];

  for (const entry of options.questions) {
    const passages = await options.search(entry.company, entry.question);
    const top = passages.slice(0, 3).map((passage) => ({
      documentId: passage.documentId,
      line: passage.line,
      similarity: Number(passage.similarity.toFixed(6)),
    }));

    if (entry.expect === "abstain") {
      const passed = top.length === 0;
      outcomes.push({
        company: entry.company,
        question: entry.question,
        expected: "abstain",
        top,
        outcome: passed ? "abstained" : "wrongly_answered",
        passed,
      });
      continue;
    }

    const expected = entry.expect;
    const found = top.some(
      (passage) =>
        passage.documentId === expected.documentId &&
        passage.line === expected.line
    );
    outcomes.push({
      company: entry.company,
      question: entry.question,
      expected,
      top,
      outcome: found ? "found" : top.length === 0 ? "abstained" : "missed",
      passed: found,
    });
  }

  const answerable = outcomes.filter((outcome) => outcome.expected !== "abstain");
  const abstain = outcomes.filter((outcome) => outcome.expected === "abstain");
  const foundInTop3 = answerable.filter((outcome) => outcome.passed).length;
  const correctAbstentions = abstain.filter((outcome) => outcome.passed).length;
  const thresholds = options.thresholds;

  return {
    threshold: options.threshold,
    foundInTop3,
    answerableQuestions: answerable.length,
    correctAbstentions,
    abstainQuestions: abstain.length,
    passed:
      foundInTop3 >= thresholds.foundInTop3 &&
      correctAbstentions >= thresholds.correctAbstentions,
    outcomes,
  };
}

export function formatEvalReport(
  result: EvalResult,
  thresholds: EvalThreshold,
  label: string
): string {
  const lines: string[] = [];
  for (const outcome of result.outcomes) {
    const expected =
      outcome.expected === "abstain"
        ? "abstain"
        : `${outcome.expected.documentId}:${outcome.expected.line}`;
    const best = outcome.top[0];
    const actual = best ? `${best.documentId}:${best.line}` : "abstain";
    lines.push(
      `${outcome.passed ? "PASS" : "FAIL"}  [${outcome.company}] ${outcome.question} ` +
        `| expected ${expected} | top ${actual} ` +
        `(${outcome.outcome}${best ? `, similarity ${best.similarity.toFixed(3)}` : ""})`
    );
  }

  lines.push("");
  lines.push(`Embedder: ${label}`);
  lines.push(`Threshold: ${result.threshold.toFixed(2)}`);
  lines.push(
    `Found in top three: ${result.foundInTop3}/${result.answerableQuestions} ` +
      `(minimum ${thresholds.foundInTop3})`
  );
  lines.push(
    `Correct abstentions: ${result.correctAbstentions}/${result.abstainQuestions} ` +
      `(minimum ${thresholds.correctAbstentions})`
  );
  lines.push(result.passed ? "Retrieval eval passed." : "Retrieval eval FAILED.");
  return lines.join("\n");
}

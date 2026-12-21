import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import {
  assertEmbeddings,
  createTestEmbedder,
  parseVectorLiteral,
  type Embedder,
} from "../src/embedding";
import {
  passageKey,
  rankPassages,
  splitPolicyPassages,
  type PolicyPassage,
  type ScoredPassage,
} from "../src/retrieval-core";
import {
  formatEvalReport,
  runEval,
  type EvalCompany,
  type EvalFile,
  type EvalResult,
} from "../src/retrieval-eval";
import { POLICY_PASSAGES_FOR_EVAL_SQL } from "../src/retrieval-queries";
import { getEnvValue } from "./env";
import { POLICY_SETS } from "./policies";
import { createRestEmbedder } from "./workers-ai";

/**
 * Runs `evals/retrieval.json` and reports found-in-the-top-three and correct
 * abstentions, exactly as the book measures retrieval.
 *
 * Default (CI, no secrets, no network, no database):
 *
 *   npm run eval:retrieval
 *
 * It uses the same seed documents and the deterministic test embedder that unit
 * tests use, so a change that breaks citation or abstention fails the build.
 *
 * Against the real Neon databases and the real model:
 *
 *   npm run eval:retrieval:real -- <shared-org-id> <enterprise-org-id>
 *
 * That run reads the passages `npm run embed` stored, embeds each question with
 * @cf/baai/bge-m3, and writes the numbers into NOTES.md.
 */

interface LoadedCompany {
  passages: PolicyPassage[];
  vectors: Map<string, number[]>;
}

const evalPath = resolve(process.cwd(), "evals", "retrieval.json");

function loadEvalFile(): EvalFile {
  return JSON.parse(readFileSync(evalPath, "utf8")) as EvalFile;
}

function loadSeedCompany(company: EvalCompany): LoadedCompany {
  const passages: PolicyPassage[] = [];
  for (const document of POLICY_SETS[company]) {
    for (const passage of splitPolicyPassages(document.content)) {
      passages.push({
        documentId: document.documentId,
        title: document.title,
        line: passage.line,
        content: passage.content,
      });
    }
  }
  return { passages, vectors: new Map() };
}

async function embedCompany(
  company: LoadedCompany,
  embedder: Embedder
): Promise<void> {
  const vectors = assertEmbeddings(
    await embedder.embed(company.passages.map((passage) => passage.content)),
    company.passages.length
  );
  company.passages.forEach((passage, index) => {
    company.vectors.set(passageKey(passage), vectors[index]);
  });
}

async function loadDatabaseCompany(
  label: string,
  url: string,
  orgId: string
): Promise<LoadedCompany> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query<{
      documentId: string;
      title: string;
      line: number;
      content: string;
      embedding: string;
    }>(POLICY_PASSAGES_FOR_EVAL_SQL, [orgId]);

    if (result.rows.length === 0) {
      throw new Error(
        `[${label}] org ${orgId} has no policy passages. Run npm run embed first.`
      );
    }

    const passages: PolicyPassage[] = result.rows.map((row) => ({
      documentId: row.documentId,
      title: row.title,
      line: Number(row.line),
      content: row.content,
    }));
    const vectors = new Map<string, number[]>();
    result.rows.forEach((row, index) => {
      vectors.set(passageKey(passages[index]), parseVectorLiteral(row.embedding));
    });

    return { passages, vectors };
  } finally {
    await client.end().catch(() => {});
  }
}

function buildEmbedder(real: boolean): Embedder {
  if (!real) {
    console.log("Embedder: deterministic test embedder (lexical, no network).");
    return createTestEmbedder();
  }

  const token = getEnvValue("WORKERS_AI_API_TOKEN");
  const accountId = getEnvValue("CLOUDFLARE_ACCOUNT_ID");
  if (!token || !accountId) {
    console.error(
      "The real run needs WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .dev.vars."
    );
    process.exit(1);
  }
  console.log("Embedder: @cf/baai/bge-m3 through the Workers AI REST API.");
  return createRestEmbedder(accountId, token);
}

async function searchCompany(options: {
  company: LoadedCompany;
  embedder: Embedder;
  threshold: number;
  question: string;
}): Promise<ScoredPassage[]> {
  const [queryVector] = assertEmbeddings(
    await options.embedder.embed([options.question]),
    1
  );
  return rankPassages(
    options.company.passages,
    options.company.vectors,
    queryVector,
    3
  ).filter((passage) => passage.similarity >= options.threshold);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useDatabase = args.includes("--database");
  const forceTest =
    args.includes("--test-embedder") ||
    getEnvValue("EMBEDDER") === "test" ||
    getEnvValue("TEST_EMBEDDER") === "1";
  const real = !forceTest && (args.includes("--real") || args.includes("--real-model"));
  const evalFile = loadEvalFile();

  const sharedOrg =
    getOptionalArg(args, "--shared-org") ??
    args.filter((arg) => !arg.startsWith("--"))[0] ??
    getEnvValue("SHARED_ORG_ID");
  const enterpriseOrg =
    getOptionalArg(args, "--enterprise-org") ??
    args.filter((arg) => !arg.startsWith("--"))[1] ??
    getEnvValue("ENTERPRISE_ORG_ID");

  if (useDatabase && (!sharedOrg || !enterpriseOrg)) {
    console.error(
      "The --database run needs the two org ids:\n" +
        "  npm run eval:retrieval:real -- <shared-org-id> <enterprise-org-id>\n" +
        "or SHARED_ORG_ID / ENTERPRISE_ORG_ID in .dev.vars."
    );
    process.exit(1);
  }

  const embedder = buildEmbedder(real);
  const threshold = real
    ? evalFile.minSimilarity.real
    : evalFile.minSimilarity.test;
  const thresholds = real ? evalFile.thresholds.real : evalFile.thresholds.test;

  const companies: Record<EvalCompany, LoadedCompany> = useDatabase
    ? {
        shared: await loadDatabaseCompany(
          "shared",
          requireDatabaseUrl("DATABASE_URL"),
          sharedOrg as string
        ),
        enterprise: await loadDatabaseCompany(
          "enterprise",
          requireDatabaseUrl("DATABASE_URL_ENTERPRISE"),
          enterpriseOrg as string
        ),
      }
    : {
        shared: loadSeedCompany("shared"),
        enterprise: loadSeedCompany("enterprise"),
      };

  if (!useDatabase) {
    await embedCompany(companies.shared, embedder);
    await embedCompany(companies.enterprise, embedder);
  }

  const result = await runEval({
    questions: evalFile.questions,
    threshold,
    thresholds,
    search: (company, question) =>
      searchCompany({
        company: companies[company],
        embedder,
        threshold,
        question,
      }),
  });

  console.log(
    formatEvalReport(
      result,
      thresholds,
      useDatabase
        ? `${embedder.model} (database passages)`
        : `${embedder.model} (seed passages)`
    )
  );

  if (!result.passed) process.exit(1);
}

function getOptionalArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function requireDatabaseUrl(name: string): string {
  const value = getEnvValue(name);
  if (!value) {
    throw new Error(`${name} is not set. Add it to .dev.vars for the database eval.`);
  }
  return value;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

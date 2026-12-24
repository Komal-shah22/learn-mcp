import { Client } from "pg";
import {
  createTestEmbedder,
  toVectorLiteral,
  type Embedder,
} from "../src/embedding";
import { splitPolicyPassages } from "../src/retrieval-core";
import {
  POLICY_DOCUMENT_UPSERT_SQL,
  POLICY_PASSAGE_DELETE_SQL,
  POLICY_PASSAGE_INSERT_SQL,
  PRODUCTS_WITH_DESCRIPTION_SQL,
  PRODUCT_EMBEDDING_UPDATE_SQL,
} from "../src/retrieval-queries";
import { getEnvValue, requireEnv } from "./env";
import { POLICY_SETS, type PolicyCompany } from "./policies";
import { createRestEmbedder } from "./workers-ai";

/**
 * Loads the two sample companies' policy documents and product-description
 * embeddings.
 *
 *   npm run embed -- <shared-org-id> <enterprise-org-id>
 *   npm run embed -- <shared-org-id> <enterprise-org-id> --test-embedder
 *
 * The real run uses bge-m3 on Workers AI through the REST API and needs
 * WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .dev.vars. The
 * `--test-embedder` run needs no network: it is for a quick local check before
 * spending the Workers AI allowance.
 *
 * The script writes as the owner role (DATABASE_URL), like the migrations and
 * seeds. The Worker never sees that URL; it reads passages through the
 * least-privilege connector under RLS.
 */

interface Target {
  label: PolicyCompany;
  orgId: string;
  url: string;
}

function usage(): never {
  console.error(
    "Usage: npm run embed -- <shared-org-id> <enterprise-org-id> [--test-embedder]\n" +
      "Find the ids with:\n" +
      "  npx wrangler d1 execute learn-mcp-step-12-auth --remote --command \"SELECT id, name FROM organization\""
  );
  process.exit(1);
}

function buildEmbedder(): Embedder {
  const wantsTest =
    process.argv.includes("--test-embedder") ||
    getEnvValue("EMBEDDER") === "test" ||
    getEnvValue("TEST_EMBEDDER") === "1";
  if (wantsTest) {
    console.log("Using the deterministic test embedder (no network, no Workers AI).");
    return createTestEmbedder();
  }

  const token = getEnvValue("WORKERS_AI_API_TOKEN");
  const accountId = getEnvValue("CLOUDFLARE_ACCOUNT_ID");
  if (!token || !accountId) {
    console.error(
      "WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for the real model.\n" +
        "Add them to .dev.vars, or rerun with --test-embedder."
    );
    process.exit(1);
  }
  console.log("Using @cf/baai/bge-m3 through the Workers AI REST API.");
  return createRestEmbedder(accountId, token);
}

async function loadCompany(
  target: Target,
  embedder: Embedder
): Promise<{ documents: number; passages: number; products: number }> {
  const client = new Client({ connectionString: target.url });
  client.on("error", (err) =>
    console.error(`[${target.label}] Postgres client error:`, err)
  );
  await client.connect();

  try {
    const documents = POLICY_SETS[target.label];

    // Embed everything first, so no database transaction is held open while the
    // model runs. Same model for passages and questions, always.
    const documentRows = documents.map((document) => {
      const passages = splitPolicyPassages(document.content);
      if (passages.length === 0) {
        throw new Error(`[${target.label}] ${document.documentId} has no rule lines.`);
      }
      return { document, passages };
    });

    const passageTexts = documentRows.flatMap((row) =>
      row.passages.map((passage) => passage.content)
    );

    const productRows = await client.query<{
      product_id: string;
      description: string;
    }>(PRODUCTS_WITH_DESCRIPTION_SQL, [target.orgId]);

    const allTexts = [
      ...passageTexts,
      ...productRows.rows.map((row) => row.description),
    ];
    const vectors = await embedder.embed(allTexts);

    const passageVectors = vectors.slice(0, passageTexts.length);
    const productVectors = vectors.slice(passageTexts.length);
    let cursor = 0;

    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        target.orgId,
      ]);

      for (const { document, passages } of documentRows) {
        await client.query(POLICY_DOCUMENT_UPSERT_SQL, [
          target.orgId,
          document.documentId,
          document.title,
          "seed:embed-policies",
        ]);
        await client.query(POLICY_PASSAGE_DELETE_SQL, [
          target.orgId,
          document.documentId,
        ]);

        for (const passage of passages) {
          await client.query(POLICY_PASSAGE_INSERT_SQL, [
            target.orgId,
            document.documentId,
            passage.line,
            passage.content,
            toVectorLiteral(passageVectors[cursor++]),
          ]);
        }
      }

      for (let index = 0; index < productRows.rows.length; index++) {
        await client.query(PRODUCT_EMBEDDING_UPDATE_SQL, [
          target.orgId,
          productRows.rows[index].product_id,
          toVectorLiteral(productVectors[index]),
        ]);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }

    return {
      documents: documentRows.length,
      passages: passageTexts.length,
      products: productRows.rows.length,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const orgIds = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (orgIds.length !== 2) usage();
  if (orgIds[0] === orgIds[1]) {
    console.error("The shared and enterprise org ids must be different.");
    process.exit(1);
  }

  const targets: Target[] = [
    { label: "shared", orgId: orgIds[0], url: requireEnv("DATABASE_URL") },
    {
      label: "enterprise",
      orgId: orgIds[1],
      url: requireEnv("DATABASE_URL_ENTERPRISE"),
    },
  ];

  const embedder = buildEmbedder();

  for (const target of targets) {
    console.log(
      `\n[${target.label}] org ${target.orgId} on ${new URL(target.url).host}`
    );
    const result = await loadCompany(target, embedder);
    console.log(
      `[${target.label}] loaded ${result.documents} document(s), ` +
        `${result.passages} passage(s) and ${result.products} product embedding(s).`
    );
  }

  console.log(`\nEmbedding run complete with ${embedder.model}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

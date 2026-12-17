import { Client } from "pg";
import { seedOrgFromDemo } from "../src/db";
import { requireEnv } from "./env";

async function main(): Promise<void> {
  const enterprise = process.argv.includes("--enterprise");
  const targetOrgId = process.argv
    .slice(2)
    .find((arg) => !arg.startsWith("--"))
    ?.trim();

  if (!targetOrgId) {
    console.error(
      "Usage: npm run db:seed -- <your-org-id>\n" +
        "       npm run db:seed:enterprise -- <enterprise-org-id>"
    );
    process.exit(1);
  }

  const envName = enterprise ? "DATABASE_URL_ENTERPRISE" : "DATABASE_URL";
  const client = new Client({ connectionString: requireEnv(envName) });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();

  try {
    // set_config(..., true) is transaction-local, so the seed must run inside
    // one explicit transaction; otherwise the tenant resets after each statement.
    await client.query("BEGIN");
    try {
      await seedOrgFromDemo(client, targetOrgId);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
    console.log(
      `Seeded sample sales data into org "${targetOrgId}" (${enterprise ? "enterprise" : "shared"} database).`
    );
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

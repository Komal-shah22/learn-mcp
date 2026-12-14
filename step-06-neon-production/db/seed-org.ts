import { Client } from "pg";
import { seedOrgFromDemo } from "../src/db";
import { requireEnv } from "./env";

async function main(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <your-org-id>");
    process.exit(1);
  }

  const client = new Client({ connectionString: requireEnv("DATABASE_URL") });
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
    console.log(`Seeded sample sales data into org "${targetOrgId}".`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { seedOrgFromDemo } from "../src/db";

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  const devVarsPath = resolve(process.cwd(), ".dev.vars");
  if (existsSync(devVarsPath)) {
    const lines = readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim() === "DATABASE_URL") {
        return trimmed.slice(eq + 1).trim();
      }
    }
  }

  throw new Error("DATABASE_URL is not set.");
}

async function main(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <your-org-id>");
    process.exit(1);
  }

  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();
  try {
    await seedOrgFromDemo(client, targetOrgId);
    console.log(`Seeded sample sales data into org "${targetOrgId}".`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

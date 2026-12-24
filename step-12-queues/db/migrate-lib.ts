import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";

/**
 * Applies every pending numbered Neon migration to one database. The same files
 * run against the shared database and every dedicated tenant database, so a
 * schema change never reaches only some tenants.
 */
export async function migrateDatabase(
  connectionString: string,
  label: string
): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error(`Postgres client error during migration (${label}):`, err);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const migrationsDir = resolve(process.cwd(), "db/migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const already = await client.query(
        "SELECT 1 FROM schema_migrations WHERE filename = $1",
        [file]
      );
      if (already.rowCount && already.rowCount > 0) {
        console.log(`[${label}] Skipping ${file} (already applied)`);
        continue;
      }

      const sql = readFileSync(join(migrationsDir, file), "utf8");
      console.log(`[${label}] Applying ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    console.log(`[${label}] All Neon migrations applied.`);
  } finally {
    await client.end();
  }
}

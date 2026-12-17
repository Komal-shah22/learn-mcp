import { getEnvValue } from "./env";
import { migrateDatabase } from "./migrate-lib";

/**
 * Runs the same numbered migrations across every tenant database in one pass.
 *
 *   DATABASE_URL              shared database (required)
 *   DATABASE_URL_ENTERPRISE   dedicated enterprise database (when the tier exists)
 *
 * If you add more dedicated databases later, add their owner URLs here in the
 * same list so they can never drift behind the shared schema.
 */
const targets = [
  { label: "shared", url: getEnvValue("DATABASE_URL") },
  { label: "enterprise", url: getEnvValue("DATABASE_URL_ENTERPRISE") },
].filter((target): target is { label: string; url: string } =>
  Boolean(target.url && target.url.trim().length > 0)
);

if (targets.length === 0) {
  console.error(
    "No tenant databases configured. Set DATABASE_URL (shared) and, when used, DATABASE_URL_ENTERPRISE."
  );
  process.exit(1);
}

const seen = new Set<string>();
let failed = false;

for (const target of targets) {
  if (seen.has(target.url)) {
    console.log(`[${target.label}] Same URL as an earlier target; skipping.`);
    continue;
  }
  seen.add(target.url);
  try {
    await migrateDatabase(target.url, target.label);
  } catch (err) {
    failed = true;
    console.error(`[${target.label}] Migration failed:`, err);
  }
}

if (failed) process.exit(1);

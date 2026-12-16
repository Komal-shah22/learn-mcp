import { requireEnv } from "./env";
import { migrateDatabase } from "./migrate-lib";

/** Apply migrations to the shared database named by DATABASE_URL. */
migrateDatabase(requireEnv("DATABASE_URL"), "shared").catch((err) => {
  console.error(err);
  process.exit(1);
});

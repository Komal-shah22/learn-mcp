import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The Cloudflare Vitest plugin starts Miniflare with the wrangler config. For a
 * Hyperdrive binding Miniflare only needs a non-empty local connection string.
 * Load it from .dev.vars when present, and fall back to a dummy URL because the
 * unit tests in this step never open a database connection.
 */
function loadDevVarsIntoProcessEnv(): void {
  const devVarsPath = resolve(process.cwd(), ".dev.vars");
  if (!existsSync(devVarsPath)) return;

  for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const equals = trimmed.indexOf("=");
    if (equals === -1) continue;

    const key = trimmed.slice(0, equals).trim();
    let value = trimmed.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key && !process.env[key]) process.env[key] = value;
  }
}

loadDevVarsIntoProcessEnv();

for (const name of [
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
]) {
  if (!process.env[name]) {
    process.env[name] = "postgresql://unused:unused@localhost:5432/unused";
  }
}

/**
 * D1 migrations run inside the test Worker with applyD1Migrations. The same
 * numbered files are the control plane used in production, so the tests never
 * hand-write a parallel schema that could drift.
 */
const d1Migrations = await readD1Migrations(resolve(process.cwd(), "migrations"));

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests never call Workers AI: the deterministic test embedder runs the
      // retrieval logic. Keep every binding local so CI needs no Cloudflare
      // login, no network and no AI usage.
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: d1Migrations,
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./tests/apply-migrations.ts"],
    include: ["test/**/*.test.ts", "tests/**/*.test.ts"],
  },
});

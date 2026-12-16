/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll } from "vitest";

interface D1Migration {
  name: string;
  queries: string[];
}

interface TestEnv {
  AUTH_DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

/**
 * Applies the real D1 migrations (0001 Better Auth, 0002 tenant registry) to
 * the test database. Miniflare gives each test file its own D1 storage, so the
 * control plane under test is the same schema production deploys.
 */
beforeAll(async () => {
  const testEnv = env as unknown as TestEnv;
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
});

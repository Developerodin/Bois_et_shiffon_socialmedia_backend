import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

/**
 * Tests against a real Postgres (npm run test:db): tests/db/**\/*.db.test.ts only. TEST_DATABASE_URL names a
 * throwaway database; every table in it is emptied before each test file. Without it, nothing runs.
 */
const url = process.env.TEST_DATABASE_URL;
if (!url) console.log("test:db skipped: set TEST_DATABASE_URL to a throwaway Postgres database to run the DB tests.");

// The suite empties every table, so it never runs against the app's own database (.env or the shell's).
const app = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
if (url && [app.DATABASE_URL, app.DATABASE_URL_UNPOOLED, process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED].includes(url)) {
  throw new Error("TEST_DATABASE_URL is the app's database; the DB tests empty every table. Use a throwaway database.");
}

export default defineConfig({
  test: {
    environment: "node",
    include: url ? ["tests/db/**/*.db.test.ts"] : [],
    passWithNoTests: true,
    globals: false,
    // One database: files run one after another, each starting from empty tables.
    fileParallelism: false,
    globalSetup: url ? ["tests/db/setup.ts"] : [],
    setupFiles: url ? ["tests/db/reset.ts"] : [],
    // Set before Prisma reads .env, which never overrides a variable that is already set.
    // OPENAI_API_KEY empty: Prisma loads .env, which holds the real key, so without this a test could reach OpenAI.
    // Dummy storage and secret keys: the code under test needs them set (credentials need a 32-byte key), and setting
    // them here keeps .env's real ones out, so only TEST_DATABASE_URL has to be given. Storage points nowhere.
    env: url
      ? {
          DATABASE_URL: url,
          DATABASE_URL_UNPOOLED: url,
          OPENAI_API_KEY: "",
          CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
          CREDENTIALS_KEY_VERSION: "1",
          // Blank, or .env's real AWS key would win over the storage below and reach the real bucket.
          AWS_ACCESS_KEY_ID: "",
          AWS_SECRET_ACCESS_KEY: "",
          // Blank, or this PC's real LinkedIn app reaches the tests (a connect check counts as an outside call).
          LINKEDIN_CLIENT_ID: "",
          LINKEDIN_CLIENT_SECRET: "",
          STORAGE_ACCESS_KEY_ID: "test",
          STORAGE_SECRET_ACCESS_KEY: "test",
          STORAGE_ENDPOINT: "http://127.0.0.1:9",
          STORAGE_REGION: "us-east-1",
          STORAGE_BUCKET: "media",
          AUTH_SECRET: "test-auth-secret-not-real-0123456789",
          CRON_SECRET: "test-cron-secret",
          OAUTH_STATE_SECRET: "test-oauth-state-secret",
        }
      : {},
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
      "server-only": path.resolve(__dirname, "tests/stubs/server-only.ts"),
    },
  },
});

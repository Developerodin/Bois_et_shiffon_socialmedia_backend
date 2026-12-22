import path from "node:path";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Real-database tests run only through npm run test:db (vitest.db.config.ts).
    exclude: [...configDefaults.exclude, "tests/db/**"],
    globals: false,
    // Never the real model or the real S3 bucket in tests, even if a module loads .env (which holds both keys); a set
    // AWS key would win over the stand-in storage the tests name (server/storage/settings.ts).
    // LinkedIn and several-account workflows are on by default; tests that need them on say so.
    env: { OPENAI_API_KEY: "", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "", LINKEDIN_ENABLED: "false", MULTI_ACCOUNT_WORKFLOWS_ENABLED: "false", GOOGLE_ADS_ENABLED: "" },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
      "server-only": path.resolve(__dirname, "tests/stubs/server-only.ts"),
    },
  },
});

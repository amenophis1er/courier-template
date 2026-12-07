import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEAM_DOMAIN: "https://example.cloudflareaccess.com",
            POLICY_AUD: "test-aud",
            // The installed wrangler.jsonc names the real host; tests pin an empty one (CR-8 asserts "no attachment links").
            PUBLIC_HOST: "",
            ENCRYPTION_KEY: "lM9BUa2BYt/dN/L2ebI1Pxem+zXUfXm4NqdTa9TiJms=",
          },
        },
      };
    }),
  ],
  test: { setupFiles: ["./test/apply-migrations.ts"] },
});

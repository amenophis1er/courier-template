import path from "node:path";
import fs from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
      // What the queue consumers must agree with: their max_retries, and that no dead-letter queue is named.
      const wrangler = fs.readFileSync(path.join(import.meta.dirname, "wrangler.jsonc"), "utf8");
      const consumerConfig = JSON.stringify({ max_retries: [...wrangler.matchAll(/"max_retries":\s*(\d+)/g)].map((m) => Number(m[1])), dead_letter_queue: /dead_letter_queue/.test(wrangler) });
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_CONSUMER_CONFIG: consumerConfig,
            TEAM_DOMAIN: "https://example.cloudflareaccess.com",
            POLICY_AUD: "test-aud",
            // The installed wrangler.jsonc names the real host; tests pin an empty one.
            PUBLIC_HOST: "",
            ENCRYPTION_KEY: "lM9BUa2BYt/dN/L2ebI1Pxem+zXUfXm4NqdTa9TiJms=",
          },
        },
      };
    }),
  ],
  test: { setupFiles: ["./test/apply-migrations.ts"] },
});

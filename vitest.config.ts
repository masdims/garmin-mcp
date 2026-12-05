import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          GARMIN_API_KEY: "test-api-key",
          OWNER_AUTH_USERNAME: "test-owner",
          OWNER_AUTH_PASSWORD: "test-owner-password-with-32-characters",
        },
      },
    }),
  ],
});

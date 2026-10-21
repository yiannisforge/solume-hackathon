import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd (the real Workers runtime) with a local D1 database
// that has the production migrations applied.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, ENVIRONMENT: 'test', LOG_LEVEL: 'error', ADMIN_TOKEN: '', COINGECKO_API_KEY: '', TOKENS_XYZ_API_KEY: '', JUPITER_API_KEY: '', ONCHAIN_WINDOWS: 'off', LIVE_DEX_SCOPE: 'all' },
        },
      }),
    ],
    test: {
      include: ['tests/**/*.test.ts'],
      setupFiles: ['./tests/setup.ts'],
      // Integration tests run real D1 statements; allow for slow CI machines.
      testTimeout: 20_000,
      // Files share one local D1 database and reset it between tests, so they must not run concurrently.
      fileParallelism: false,
    },
  };
});

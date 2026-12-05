import { readFile } from 'node:fs/promises';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd (the real Workers runtime) with a local D1 database
// that has the production migrations applied.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  // The stylesheet as text, for the layout-contract tests (CSS imports are not loaded inside workerd). Line endings are
  // normalised: a Windows checkout (core.autocrlf) has CRLF, and the tests match multi-line text with \n.
  const styles = (await readFile('./src/frontend/styles.css', 'utf8')).replace(/\r\n/g, '\n');
  // The production config as text, for the feature-flag contract test (which DEXes production switches on).
  const wrangler = await readFile('./wrangler.jsonc', 'utf8');
  const robots = await readFile('./public/robots.txt', 'utf8');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        // Every DEX on in tests (production may switch some off in wrangler.jsonc): the multi-DEX suites keep running.
        // The scripted token provider (tests/helpers.ts) is Jupiter-shaped, so suites default to Jupiter; GMGN suites set gmgn.
        // Every switch a local .dev.vars may set is pinned here, so a developer's own settings never change a test.
        miniflare: {
          // The suite fires hundreds of requests from one "IP" per minute: the production ceilings would trip. The 429
          // behaviour is tested with stub bindings (tests/rate-limit.test.ts).
          ratelimits: {
            API_RL: { namespace_id: '1001', simple: { limit: 1_000_000, period: 60 } },
            API_RL_HEAVY: { namespace_id: '1002', simple: { limit: 1_000_000, period: 60 } },
            ADMIN_RL: { namespace_id: '1003', simple: { limit: 1_000_000, period: 60 } },
          },
          bindings: { TEST_MIGRATIONS: migrations, TEST_STYLES: styles, TEST_WRANGLER: wrangler, TEST_ROBOTS: robots, ENVIRONMENT: 'test', LOG_LEVEL: 'error', EDGE_CACHE: 'off', ADMIN_TOKEN: '', COINGECKO_API_KEY: '', MARKET_ACTIVITY: 'off', TOKENS_XYZ_API_KEY: '', JUPITER_API_KEY: '', GMGN_API_KEY: '', TOKEN_MARKET_PROVIDER: 'jupiter', ONCHAIN_WINDOWS: 'off', LIVE_DEX_SCOPE: 'all', DEX_METEORA: 'on', DEX_RAYDIUM: 'on', DEX_ORCA: 'on' },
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

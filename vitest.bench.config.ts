import { defineConfig } from 'vitest/config';
import base from './vitest.config.ts';

// The CoinGecko consumption benchmark (bench/): the real schedule, provider, collector and budget on a virtual clock.
// Not part of `npm test`: it simulates whole days and takes minutes.
export default defineConfig(async (env) => {
  const resolved = await (typeof base === 'function' ? base(env) : base);
  return { ...resolved, test: { ...resolved.test, include: ['bench/**/*.bench.ts'], setupFiles: [], testTimeout: 900_000, disableConsoleIntercept: true } };
});

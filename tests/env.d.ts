import type { D1Migration } from 'cloudflare:test';

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_STYLES: string;
      TEST_WRANGLER: string;
    TEST_ROBOTS: string;
    }
  }
}
export {};

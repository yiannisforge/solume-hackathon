/** Validation for public API inputs. Everything user-supplied passes through here. */
import { z } from 'zod';
import { BADGE_PAGE, BADGE_SORT_CODES } from '../../shared/badge';
import { ASSET_TYPES, CANDIDATE_STATUSES, TIMEFRAMES, isValidSort } from '../../shared/domain';

const csv = <T extends z.ZodType<unknown, string>>(item: T, max: number) =>
  z
    .string()
    .max(600)
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []))
    .pipe(z.array(item).max(max));

const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'invalid identifier');

export const mintParam = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'invalid mint address');

export const timeframeQuery = z.enum(TIMEFRAMES).optional().default('1h');

export const assetListQuery = z.object({
  timeframe: timeframeQuery,
  /** An asset sort (SORT_FIELDS) or a venue sort `kind:quote:family` (see shared/domain.ts). */
  sort: z
    .string()
    .max(40)
    .refine((v) => isValidSort(v), 'invalid sort')
    .optional()
    .default('volume'),
  direction: z.enum(['asc', 'desc']).optional().default('desc'),
  type: csv(z.enum(ASSET_TYPES), ASSET_TYPES.length),
  issuer: csv(slug, 20),
  /**
   * Scanner selection, both multi-select (comma-separated): the asset must have an eligible pool on one of the
   * selected tracked DEXes quoted in one of the selected currencies. Absent / unknown / legacy `all`, `both` = every
   * DEX, both quotes (see shared/venues.ts parseDexParam / parseQuoteParam).
   */
  dex: csv(slug, 20),
  quote: csv(slug, 8),
  status: csv(z.enum(['verified', 'corroborated']), 2),
  search: z.string().trim().max(64).optional(),
  /** active = only assets with a pool matching the DEX × quote selection; all = include assets without a matching pool. */
  markets: z.enum(['active', 'all']).optional().default('active'),
  /**
   * Minimum LP-attributable fees (USD) for the selected timeframe: the asset needs a matching pool whose live
   * selected-timeframe LP fees are at least this (a pool without a fee figure never qualifies). 0 = any.
   */
  minFees: z.coerce.number().min(0).max(10_000_000).optional().default(0),
  fee: z.enum(['all', 'none', 'bearing']).optional().default('all'),
  new: z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  // The visible page is what the live service keeps refreshed, so pages stay small.
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).max(10_000).optional().default(0),
});
export type AssetListQuery = z.infer<typeof assetListQuery>;

/** Badge API (GET /api/badge/v1/*): short parameter names, one badge screen per page. */
export const badgeMarketsQuery = z.object({
  tf: timeframeQuery,
  /** Sort code (shared/badge.ts BADGE_SORTS). */
  s: z.enum(BADGE_SORT_CODES).optional().default('vol'),
  o: z.coerce.number().int().min(0).max(10_000).optional().default(0),
  n: z.coerce.number().int().min(1).max(BADGE_PAGE.markets.max).optional().default(BADGE_PAGE.markets.default),
});
export type BadgeMarketsQuery = z.infer<typeof badgeMarketsQuery>;

export const badgeAssetQuery = z.object({
  tf: timeframeQuery,
  o: z.coerce.number().int().min(0).max(10_000).optional().default(0),
  n: z.coerce.number().int().min(1).max(BADGE_PAGE.pools.max).optional().default(BADGE_PAGE.pools.default),
  /** One pool of the asset by address (the pool detail screen). */
  pool: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'invalid pool address').optional(),
});
export type BadgeAssetQuery = z.infer<typeof badgeAssetQuery>;

export const candidateListQuery = z.object({
  status: csv(z.enum(CANDIDATE_STATUSES), CANDIDATE_STATUSES.length),
  search: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(100),
  offset: z.coerce.number().int().min(0).max(10_000).optional().default(0),
});

/** Escape LIKE wildcards in user search text. */
export function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

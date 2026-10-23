/** Validation for public API inputs. Everything user-supplied passes through here. */
import { z } from 'zod';
import { ASSET_TYPES, CANDIDATE_STATUSES, QUOTE_FILTERS, SORT_FIELDS, TIMEFRAMES } from '../../shared/domain';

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
  sort: z.enum(SORT_FIELDS).optional().default('volume'),
  direction: z.enum(['asc', 'desc']).optional().default('desc'),
  type: csv(z.enum(ASSET_TYPES), ASSET_TYPES.length),
  issuer: csv(slug, 20),
  dex: csv(slug, 20),
  status: csv(z.enum(['verified', 'corroborated']), 2),
  search: z.string().trim().max(64).optional(),
  markets: z.enum(['active', 'all']).optional().default('active'),
  /** Quote-pool filter: the asset must have an eligible Meteora pool quoted in SOL, in USDC, or both (all = either). */
  quote: z.enum(QUOTE_FILTERS).optional().default('all'),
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

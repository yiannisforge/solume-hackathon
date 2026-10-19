/**
 * DEX enrichment providers, tried in order; the first whose supports() matches
 * a pool enriches it. To add a DEX, implement DexEnrichmentProvider and append it.
 */
import { meteoraDlmmEnrichment } from './meteora';
import type { DexEnrichmentProvider } from './types';

export const dexEnrichmentProviders: DexEnrichmentProvider[] = [meteoraDlmmEnrichment];

/** Free DEX-native pool sources, consulted for discovery and refresh in this order. */
import { meteoraPoolSource } from './meteora-pools';
import { raydiumPoolSource } from './raydium-pools';
import type { PoolSource } from './types';

export const freePoolSources: PoolSource[] = [meteoraPoolSource, raydiumPoolSource];

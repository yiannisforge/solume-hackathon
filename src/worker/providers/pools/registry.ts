/** Free DEX-native pool sources, consulted for discovery and refresh in this order. */
import { meteoraDammPoolSource, meteoraPoolSource, meteoraProPoolSource } from './meteora-pools';
import { orcaPoolSource } from './orca-pools';
import { raydiumPoolSource } from './raydium-pools';
import type { PoolSource } from './types';

export const freePoolSources: PoolSource[] = [meteoraPoolSource, meteoraDammPoolSource, meteoraProPoolSource, raydiumPoolSource, orcaPoolSource];

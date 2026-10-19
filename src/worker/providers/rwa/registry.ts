/**
 * The list of tokenized-asset sources Solume synchronises. To add an issuer,
 * implement RwaSourceAdapter in a new file and append it here (see README).
 */
import type { AppConfig } from '../../config';
import { backpackAdapter } from './backpack';
import { createJupiterAdapter } from './jupiter';
import { ondoAdapter } from './ondo';
import { preStocksAdapter } from './prestocks';
import { rwaSonarAdapter } from './rwa-sonar';
import { superstateAdapter } from './superstate';
import { createTokensXyzAdapter } from './tokens-xyz';
import type { RwaSourceAdapter } from './types';
import { xStocksAdapter } from './xstocks';

export function createRwaSources(config: AppConfig): RwaSourceAdapter[] {
  return [
    // First-party issuer sources (VERIFIED)
    xStocksAdapter,
    backpackAdapter,
    ondoAdapter,
    superstateAdapter,
    preStocksAdapter,
    // Independent registries (CORROBORATED when combined weight >= threshold)
    rwaSonarAdapter,
    createJupiterAdapter(config.jupiterApiKey),
    createTokensXyzAdapter(config.tokensXyzApiKey),
  ];
}

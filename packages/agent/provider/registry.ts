import type { LLMProvider, ProviderConfig } from '../types.ts';
import { AnthropicProvider } from './anthropic-provider.ts';
import { OpenAiCompatibleProvider, type ProviderFetchFn } from './openai-provider.ts';

export interface ProviderCreatorOptions {
  fetchFn?: ProviderFetchFn;
  onWarning?: (message: string) => void;
}

export type ProviderCreator = (
  config: ProviderConfig,
  options?: ProviderCreatorOptions,
) => LLMProvider;

/**
 * Registry mapping provider type identifiers (e.g. `openai`, `anthropic`)
 * to concrete provider constructors.
 */
export class ProviderRegistry {
  private readonly creators = new Map<string, ProviderCreator>();

  constructor() {
    this.register('openai', (cfg, opts) => new OpenAiCompatibleProvider(cfg, opts));
    this.register('anthropic', (cfg, opts) => new AnthropicProvider(cfg, opts));
  }

  register(type: string, creator: ProviderCreator): void {
    this.creators.set(type.toLowerCase(), creator);
  }

  has(type: string): boolean {
    return this.creators.has(type.toLowerCase());
  }

  listTypes(): string[] {
    return Array.from(this.creators.keys());
  }

  getCreator(type: string): ProviderCreator | undefined {
    return this.creators.get(type.toLowerCase());
  }
}

export const defaultProviderRegistry = new ProviderRegistry();

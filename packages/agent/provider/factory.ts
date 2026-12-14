import type { LLMProvider, ProviderConfig } from '../types.ts';
import { defaultProviderRegistry, type ProviderCreatorOptions, type ProviderRegistry } from './registry.ts';

export interface CreateProviderOptions extends ProviderCreatorOptions {
  registry?: ProviderRegistry;
}

/**
 * Creates a provider instance via the registry, emitting an explicit warning
 * if `thinking` is configured on a non-Anthropic backend.
 */
export function createProvider(
  config: ProviderConfig,
  options: CreateProviderOptions = {},
): LLMProvider {
  const registry = options.registry ?? defaultProviderRegistry;
  const type = config.type.toLowerCase();
  const creator = registry.getCreator(type);

  if (!creator) {
    throw new Error(
      `Unsupported provider type "${config.type}". Registered types: [${registry.listTypes().join(', ')}]`,
    );
  }

  if (type !== 'anthropic' && config.thinking?.enabled) {
    const warn = options.onWarning ?? ((msg: string) => console.warn(`[wuzi-agent] ${msg}`));
    warn(
      `Thinking mode is only supported for "anthropic" providers; ignoring thinking config for "${config.type}".`,
    );
  }

  return creator(config, {
    fetchFn: options.fetchFn,
    onWarning: options.onWarning,
  });
}

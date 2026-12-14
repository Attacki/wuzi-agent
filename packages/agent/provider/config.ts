import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { WuziConfig } from '../types.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface LoadConfigOptions {
  cwd: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  /** When true, throws `ConfigError` immediately if any `${ENV_NAME}` reference is unset. */
  strictEnv?: boolean;
}

export interface LoadedConfigResult {
  config: WuziConfig;
  loadedFiles: string[];
  allMissing: boolean;
  missingEnvVars: string[];
}

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively merges plain objects where keys in `override` supersede `base`.
 * Arrays and primitives are replaced directly; `undefined` fields do not overwrite.
 */
export function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override: Record<string, unknown>,
): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) {
      continue;
    }
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(val)) {
      result[key] = deepMerge(existing, val);
    } else if (Array.isArray(val)) {
      result[key] = [...val];
    } else if (isPlainObject(val)) {
      result[key] = deepMerge({}, val);
    } else {
      result[key] = val;
    }
  }
  return result as T;
}

/**
 * Recursively interpolates `${ENV_NAME}` placeholders from `env`.
 * Collects missing variable names rather than hardcoding fallbacks.
 */
export function interpolateEnvVars<T>(
  value: T,
  env: Record<string, string | undefined> = process.env,
  missingOut: string[] = [],
): T {
  if (typeof value === 'string') {
    return value.replace(ENV_VAR_PATTERN, (_full, varName: string) => {
      const resolved = env[varName];
      if (resolved === undefined || resolved === '') {
        if (!missingOut.includes(varName)) {
          missingOut.push(varName);
        }
        return '';
      }
      return resolved;
    }) as unknown as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvVars(item, env, missingOut)) as unknown as T;
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateEnvVars(v, env, missingOut);
    }
    return out as T;
  }

  return value;
}

export function getConfigLayerPaths(cwd: string, homeDir = os.homedir()): [string, string, string] {
  const resolvedCwd = path.resolve(cwd);
  return [
    path.join(homeDir, '.wuzi', 'config.yaml'),
    path.join(resolvedCwd, '.wuzi', 'config.yaml'),
    path.join(resolvedCwd, '.wuzi', 'user-config.yaml'),
  ];
}

export const DEFAULT_CONFIG: WuziConfig = {
  provider: {
    type: 'openai',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    api_key: '${OPENAI_API_KEY}',
  },
  mode: 'agent',
  max_turns: 30,
  turn_timeout_ms: 300_000,
  tool_timeout_ms: 30_000,
  security: {
    tier: 'default',
  },
  context: {
    max_tokens: 64_000,
    compact_threshold_ratio: 0.8,
    keep_recent_turns: 4,
    spill_char_threshold: 8_000,
    offload_total_char_budget: 32_000,
  },
};

/**
 * Loads and deep-merges three configuration layers:
 * `~/.wuzi/config.yaml` < `{cwd}/.wuzi/config.yaml` < `{cwd}/.wuzi/user-config.yaml`.
 */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfigResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const layerPaths = getConfigLayerPaths(options.cwd, homeDir);

  let merged: Record<string, unknown> = deepMerge({}, DEFAULT_CONFIG as unknown as Record<string, unknown>);
  const loadedFiles: string[] = [];

  for (const filePath of layerPaths) {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch {
      continue;
    }

    loadedFiles.push(filePath);
    if (!raw.trim()) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(raw);
    } catch (err) {
      throw new ConfigError(`Failed to parse YAML config "${filePath}": ${(err as Error).message}`);
    }

    if (parsed !== null && parsed !== undefined) {
      if (!isPlainObject(parsed)) {
        throw new ConfigError(`Config file "${filePath}" must contain a YAML mapping at root.`);
      }
      merged = deepMerge(merged, parsed);
    }
  }

  const allMissing = loadedFiles.length === 0;
  const missingEnvVars: string[] = [];
  const interpolated = interpolateEnvVars(merged, env, missingEnvVars) as unknown as WuziConfig;

  if (options.strictEnv && missingEnvVars.length > 0) {
    throw new ConfigError(
      `Missing required environment variable(s) referenced in config: ${missingEnvVars.join(', ')}`,
    );
  }

  return {
    config: interpolated,
    loadedFiles,
    allMissing,
    missingEnvVars,
  };
}

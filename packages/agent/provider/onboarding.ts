import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionTier, WuziConfig } from '../types.ts';

export type PromptAskFn = (question: string) => Promise<string>;

export interface OnboardingOptions {
  cwd: string;
  homeDir?: string;
  ask: PromptAskFn;
  writeLine?: (text: string) => void;
}

export interface OnboardingResult {
  savedPath: string;
  rawConfig: Record<string, unknown>;
}

/**
 * Interactive setup wizard invoked when all three config layers are missing.
 * Always writes `${ENV_NAME}` placeholders for `api_key` rather than plaintext secrets.
 */
export async function runConfigOnboarding(options: OnboardingOptions): Promise<OnboardingResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const out = options.writeLine ?? ((t: string) => process.stdout.write(`${t}\n`));

  out('\nNo wuzi-agent configuration found. Let us create an initial config.yaml.\n');

  const rawType = (await options.ask('Provider type [openai / anthropic] (default: openai): ')).trim().toLowerCase();
  const providerType = rawType === 'anthropic' ? 'anthropic' : 'openai';

  const defaultBaseUrl =
    providerType === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1';
  const baseUrlInput = (await options.ask(`Base URL (default: ${defaultBaseUrl}): `)).trim();
  const baseUrl = baseUrlInput || defaultBaseUrl;

  const defaultModel =
    providerType === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4o';
  const modelInput = (await options.ask(`Model name (default: ${defaultModel}): `)).trim();
  const model = modelInput || defaultModel;

  const defaultEnvName = providerType === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
  const envInput = (
    await options.ask(`API key environment variable name (default: ${defaultEnvName}): `)
  )
    .trim()
    .replace(/^\$\{/, '')
    .replace(/\}$/, '');
  const envVarName = envInput || defaultEnvName;

  const tierInput = (
    await options.ask('Security permission tier [strict / default / permissive] (default: default): ')
  )
    .trim()
    .toLowerCase();
  const tier: PermissionTier =
    tierInput === 'strict' || tierInput === 'permissive' ? tierInput : 'default';

  const scopeInput = (
    await options.ask('Save location [global (~/.wuzi/config.yaml) / project (.wuzi/config.yaml)] (default: global): ')
  )
    .trim()
    .toLowerCase();

  const savedPath =
    scopeInput === 'project'
      ? path.join(path.resolve(options.cwd), '.wuzi', 'config.yaml')
      : path.join(homeDir, '.wuzi', 'config.yaml');

  const rawConfig: WuziConfig = {
    provider: {
      type: providerType,
      base_url: baseUrl,
      model,
      api_key: `\${${envVarName}}`,
      ...(providerType === 'anthropic'
        ? {
            thinking: {
              enabled: false,
              budget_tokens: 4096,
            },
          }
        : {}),
    },
    mode: 'agent',
    max_turns: 30,
    security: {
      tier,
    },
  };

  await fs.mkdir(path.dirname(savedPath), { recursive: true });
  await fs.writeFile(savedPath, Bun.YAML.stringify(rawConfig, null, 2), 'utf-8');

  out(`\nSaved config to ${savedPath}`);
  out(`Make sure ${envVarName} is set in your environment before sending requests.\n`);

  return {
    savedPath,
    rawConfig: rawConfig as unknown as Record<string, unknown>,
  };
}

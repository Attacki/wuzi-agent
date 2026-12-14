import os from 'node:os';
import type { SystemSegment } from '../types.ts';

export interface EnvInfoInput {
  cwd: string;
  shellName?: string;
  now?: Date;
  instructionsText?: string;
}

/**
 * Builds the dynamic environment + project instructions segment placed AFTER
 * the stable prefix so prompt caches on segments 01-07 are preserved.
 */
export function buildEnvironmentSegment(input: EnvInfoInput): SystemSegment {
  const now = input.now ?? new Date();
  const lines = [
    '# Environment',
    `- Workspace (cwd): ${input.cwd}`,
    `- Platform: ${process.platform} (${os.release()})`,
    `- Architecture: ${process.arch}`,
    `- Runtime: Bun ${typeof Bun !== 'undefined' ? Bun.version : process.version}`,
    `- Date: ${now.toISOString().slice(0, 10)}`,
  ];

  if (input.shellName) {
    lines.push(`- Shell: ${input.shellName}`);
  }

  if (input.instructionsText && input.instructionsText.trim()) {
    lines.push('', '# Project & User Instructions (AGENTS.md)', input.instructionsText.trim());
  }

  return {
    id: 'env_and_instructions',
    cacheable: false,
    content: lines.join('\n'),
  };
}

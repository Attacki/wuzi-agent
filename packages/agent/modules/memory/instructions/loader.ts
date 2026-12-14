import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PathEscapeError, safeResolve } from '@wuzi-agent/tools';

export interface InstructionLayerResult {
  layer: 'user' | 'project';
  sourcePath: string;
  content: string;
}

export interface LoadedInstructions {
  combinedText: string;
  layers: InstructionLayerResult[];
  warnings: string[];
}

export interface LoadInstructionsOptions {
  cwd: string;
  homeDir?: string;
  maxIncludeDepth?: number;
}

const INCLUDE_LINE_REGEX = /^@include\s+(.+?)\s*$/;

function stripOptionalQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

async function expandIncludes(params: {
  filePath: string;
  layerRoot: string;
  depth: number;
  maxDepth: number;
  stack: Set<string>;
  warnings: string[];
}): Promise<string> {
  const { filePath, layerRoot, depth, maxDepth, stack, warnings } = params;
  const canonical = path.resolve(filePath);
  const rawContent = await fs.readFile(canonical, 'utf-8');
  const lines = rawContent.split(/\r?\n/);
  const outputLines: string[] = [];

  for (const line of lines) {
    const match = line.match(INCLUDE_LINE_REGEX);
    if (!match) {
      outputLines.push(line);
      continue;
    }

    const rawTarget = stripOptionalQuotes(match[1] ?? '');
    if (!rawTarget) {
      warnings.push(`Empty @include directive in "${canonical}"`);
      outputLines.push(`<!-- @include ignored: empty path -->`);
      continue;
    }

    if (depth >= maxDepth) {
      const msg = `@include max depth (${maxDepth}) exceeded for "${rawTarget}" in "${canonical}"`;
      warnings.push(msg);
      outputLines.push(`<!-- ${msg} -->`);
      continue;
    }

    let resolvedTarget: string;
    try {
      // Target is relative to current file's directory, bounded inside `layerRoot`.
      const candidateFromDir = path.resolve(path.dirname(canonical), rawTarget);
      resolvedTarget = safeResolve(layerRoot, candidateFromDir);
    } catch (err) {
      if (err instanceof PathEscapeError) {
        const msg = `@include path escape blocked for "${rawTarget}" in "${canonical}"`;
        warnings.push(msg);
        outputLines.push(`<!-- ${msg} -->`);
        continue;
      }
      const msg = `@include failed to resolve "${rawTarget}": ${(err as Error).message}`;
      warnings.push(msg);
      outputLines.push(`<!-- ${msg} -->`);
      continue;
    }

    const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
    if (stack.has(normTarget)) {
      const msg = `@include cycle detected for "${rawTarget}" in "${canonical}"`;
      warnings.push(msg);
      outputLines.push(`<!-- ${msg} -->`);
      continue;
    }

    try {
      stack.add(normTarget);
      const expanded = await expandIncludes({
        filePath: resolvedTarget,
        layerRoot,
        depth: depth + 1,
        maxDepth,
        stack,
        warnings,
      });
      outputLines.push(expanded);
    } catch (err) {
      const msg = `@include unreadable file "${rawTarget}": ${(err as Error).message}`;
      warnings.push(msg);
      outputLines.push(`<!-- ${msg} -->`);
    } finally {
      stack.delete(normTarget);
    }
  }

  return outputLines.join('\n');
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Loads multi-layer `AGENTS.md` instructions (user `~/.wuzi/AGENTS.md` + project `{cwd}/AGENTS.md`),
 * expanding `@include` directives up to `maxIncludeDepth` (default 3) with path-escape blocking
 * and graceful degradation.
 */
export async function loadAgentInstructions(
  options: LoadInstructionsOptions,
): Promise<LoadedInstructions> {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = path.resolve(options.cwd);
  const maxDepth = options.maxIncludeDepth ?? 3;

  const candidates: Array<{ layer: 'user' | 'project'; filePath: string; layerRoot: string }> = [
    {
      layer: 'user',
      filePath: path.join(homeDir, '.wuzi', 'AGENTS.md'),
      layerRoot: path.join(homeDir, '.wuzi'),
    },
    {
      layer: 'project',
      filePath: path.join(cwd, 'AGENTS.md'),
      layerRoot: cwd,
    },
  ];

  const layers: InstructionLayerResult[] = [];
  const warnings: string[] = [];

  for (const candidate of candidates) {
    if (!(await fileExists(candidate.filePath))) {
      continue;
    }

    try {
      const normRootFile =
        process.platform === 'win32' ? candidate.filePath.toLowerCase() : candidate.filePath;
      const expanded = await expandIncludes({
        filePath: candidate.filePath,
        layerRoot: candidate.layerRoot,
        depth: 0,
        maxDepth,
        stack: new Set([normRootFile]),
        warnings,
      });
      if (expanded.trim()) {
        layers.push({
          layer: candidate.layer,
          sourcePath: candidate.filePath,
          content: expanded.trim(),
        });
      }
    } catch (err) {
      warnings.push(`Failed to load ${candidate.layer} AGENTS.md (${candidate.filePath}): ${(err as Error).message}`);
    }
  }

  const combinedText = layers
    .map((l) => `<!-- ${l.layer.toUpperCase()} AGENTS.md (${l.sourcePath}) -->\n${l.content}`)
    .join('\n\n');

  return { combinedText, layers, warnings };
}

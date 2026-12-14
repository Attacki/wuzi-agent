import fs from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, okResult } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface SearchContentArgs {
  pattern: string;
  path?: string;
  glob?: string;
  case_insensitive?: boolean;
  max_results?: number;
}

export const MAX_SEARCH_CONTENT_LIMIT = 50;
const MAX_SEARCHABLE_FILE_BYTES = 2 * 1024 * 1024;

function looksBinary(buffer: Uint8Array): boolean {
  const sampleLen = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

async function collectFiles(
  targetPath: string,
  cwd: string,
  sandboxRoots: string[] | undefined,
  globFilter: Bun.Glob | null,
  signal?: AbortSignal,
): Promise<string[]> {
  const stat = await fs.stat(targetPath);
  if (stat.isFile()) {
    return [targetPath];
  }

  const results: string[] = [];
  const walkGlob = new Bun.Glob('**/*');
  for await (const relEntry of walkGlob.scan({ cwd: targetPath, onlyFiles: true, dot: true })) {
    if (signal?.aborted) {
      break;
    }
    const posix = relEntry.replace(/\\/g, '/');
    const segments = posix.split('/');
    if (segments.includes('.git') || segments.includes('node_modules')) {
      continue;
    }
    if (globFilter && !globFilter.match(posix) && !globFilter.match(path.posix.basename(posix))) {
      continue;
    }
    try {
      const abs = safeResolve(targetPath, relEntry, [cwd, ...(sandboxRoots ?? [])]);
      results.push(abs);
    } catch {
      // Skip paths escaping sandbox via symlink.
    }
  }
  results.sort();
  return results;
}

export function createSearchContentTool(): ToolDefinition<SearchContentArgs> {
  return {
    name: 'search_content',
    description: `Search file contents using a regular expression inside the workspace (capped at ${MAX_SEARCH_CONTENT_LIMIT} matches).`,
    access: 'read',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern to search for.' },
        path: { type: 'string', description: 'Optional file or directory path inside the workspace.' },
        glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.ts").' },
        case_insensitive: { type: 'boolean', description: 'Perform case-insensitive search.' },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_CONTENT_LIMIT,
          description: `Optional match cap (default and max ${MAX_SEARCH_CONTENT_LIMIT}).`,
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.path === 'string' ? [args.path] : []),
    async execute(args, context) {
      if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
        return errResult('Argument "pattern" must be a non-empty regular expression string.');
      }

      let regex: RegExp;
      try {
        regex = new RegExp(args.pattern, args.case_insensitive ? 'i' : '');
      } catch (err) {
        return errResult(`Invalid regular expression "${args.pattern}": ${(err as Error).message}`);
      }

      let targetPath = context.cwd;
      if (args.path) {
        try {
          targetPath = safeResolve(context.cwd, args.path, context.sandboxRoots);
        } catch (err) {
          if (err instanceof PathEscapeError) {
            return errResult(err.message);
          }
          throw err;
        }
      }

      try {
        await fs.stat(targetPath);
      } catch (err) {
        return errResult(`Cannot access "${args.path ?? '.'}": ${(err as Error).message}`);
      }

      const globFilter = args.glob ? new Bun.Glob(args.glob.replace(/\\/g, '/')) : null;
      const limit = Math.min(
        Math.max(1, Math.floor(args.max_results ?? MAX_SEARCH_CONTENT_LIMIT)),
        MAX_SEARCH_CONTENT_LIMIT,
      );

      const files = await collectFiles(
        targetPath,
        context.cwd,
        context.sandboxRoots,
        globFilter,
        context.signal,
      );

      const matches: string[] = [];
      let truncated = false;

      for (const filePath of files) {
        if (context.signal?.aborted) {
          return errResult('search_content aborted.');
        }

        let fileStat;
        try {
          fileStat = await fs.stat(filePath);
        } catch {
          continue;
        }
        if (fileStat.size > MAX_SEARCHABLE_FILE_BYTES) {
          continue;
        }

        let raw: Uint8Array;
        try {
          raw = new Uint8Array(await fs.readFile(filePath));
        } catch {
          continue;
        }
        if (looksBinary(raw)) {
          continue;
        }

        const rel = path.relative(context.cwd, filePath).replace(/\\/g, '/') || path.basename(filePath);
        const lines = new TextDecoder('utf-8').decode(raw).split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (regex.test(line)) {
            if (matches.length >= limit) {
              truncated = true;
              break;
            }
            const trimmedLine = line.length > 300 ? `${line.slice(0, 300)}...` : line;
            matches.push(`${rel}:${i + 1}: ${trimmedLine}`);
          }
        }

        if (truncated) {
          break;
        }
      }

      if (matches.length === 0) {
        return okResult(`No matches found for /${args.pattern}/`, { count: 0, truncated: false });
      }

      const footer = truncated
        ? `\n\n... [truncated at ${limit} matches; refine pattern or path]`
        : '';
      return okResult(`${matches.join('\n')}${footer}`, {
        count: matches.length,
        truncated,
      });
    },
  };
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, okResult } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface FindFilesArgs {
  pattern: string;
  path?: string;
  max_results?: number;
}

export const MAX_FIND_FILES_LIMIT = 200;

function hasTraversalSegment(pattern: string): boolean {
  const normalized = pattern.replace(/\\/g, '/');
  if (path.isAbsolute(pattern) || /^[a-zA-Z]:/.test(pattern)) {
    return true;
  }
  return normalized.split('/').some((segment) => segment === '..');
}

function isIgnoredDefault(relPosix: string, explicitPattern: string): boolean {
  const segments = relPosix.split('/');
  if (segments.includes('.git') && !explicitPattern.includes('.git')) {
    return true;
  }
  if (segments.includes('node_modules') && !explicitPattern.includes('node_modules')) {
    return true;
  }
  return false;
}

export function createFindFilesTool(): ToolDefinition<FindFilesArgs> {
  return {
    name: 'find_files',
    description: `Find files matching a glob pattern inside the workspace (capped at ${MAX_FIND_FILES_LIMIT} results).`,
    access: 'read',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g. "**/*.ts", "src/*.json").' },
        path: { type: 'string', description: 'Optional subdirectory inside workspace to search from.' },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_FIND_FILES_LIMIT,
          description: `Optional result cap (default and max ${MAX_FIND_FILES_LIMIT}).`,
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.path === 'string' ? [args.path] : []),
    async execute(args, context) {
      if (typeof args.pattern !== 'string' || args.pattern.trim() === '') {
        return errResult('Argument "pattern" must be a non-empty glob string.');
      }
      if (hasTraversalSegment(args.pattern)) {
        return errResult(`Glob pattern "${args.pattern}" cannot contain ".." or absolute paths.`);
      }

      let searchRoot = context.cwd;
      if (args.path) {
        try {
          searchRoot = safeResolve(context.cwd, args.path, context.sandboxRoots);
        } catch (err) {
          if (err instanceof PathEscapeError) {
            return errResult(err.message);
          }
          throw err;
        }
      }

      try {
        const stat = await fs.stat(searchRoot);
        if (!stat.isDirectory()) {
          return errResult(`"${args.path ?? '.'}" is not a directory.`);
        }
      } catch (err) {
        return errResult(`Cannot access search root: ${(err as Error).message}`);
      }

      const limit = Math.min(Math.max(1, Math.floor(args.max_results ?? MAX_FIND_FILES_LIMIT)), MAX_FIND_FILES_LIMIT);
      const glob = new Bun.Glob(args.pattern.replace(/\\/g, '/'));
      const matches: string[] = [];
      let truncated = false;

      for await (const relEntry of glob.scan({ cwd: searchRoot, onlyFiles: true, dot: true })) {
        if (context.signal?.aborted) {
          return errResult('find_files aborted.');
        }

        const posixFromRoot = relEntry.replace(/\\/g, '/');
        if (isIgnoredDefault(posixFromRoot, args.pattern)) {
          continue;
        }

        // Verify symlink containment before reporting.
        try {
          const absCandidate = safeResolve(searchRoot, relEntry, [context.cwd, ...(context.sandboxRoots ?? [])]);
          const relFromCwd = path.relative(context.cwd, absCandidate).replace(/\\/g, '/');
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
          matches.push(relFromCwd);
        } catch {
          // Skip symlinked entries pointing outside allowed roots.
        }
      }

      matches.sort();
      if (matches.length === 0) {
        return okResult(`No files matched pattern "${args.pattern}".`, { count: 0, truncated: false });
      }

      const footer = truncated
        ? `\n\n... [truncated at ${limit} results; narrow your pattern or path]`
        : '';
      return okResult(`${matches.join('\n')}${footer}`, {
        count: matches.length,
        truncated,
      });
    },
  };
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, okResult } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface WriteFileArgs {
  path: string;
  content: string;
}

export function createWriteFileTool(): ToolDefinition<WriteFileArgs> {
  return {
    name: 'write_file',
    description:
      'Create a new file or overwrite an existing file with the given UTF-8 content. Creates parent directories automatically.',
    access: 'write',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute path inside the workspace.' },
        content: { type: 'string', description: 'Full file contents to write.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.path === 'string' ? [args.path] : []),
    async execute(args, context) {
      if (typeof args.content !== 'string') {
        return errResult('Argument "content" must be a string.');
      }

      let resolved: string;
      try {
        resolved = safeResolve(context.cwd, args.path, context.sandboxRoots);
      } catch (err) {
        if (err instanceof PathEscapeError) {
          return errResult(err.message);
        }
        throw err;
      }

      let existed = false;
      try {
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
          return errResult(`"${args.path}" is a directory and cannot be overwritten as a file.`);
        }
        existed = true;
      } catch {
        existed = false;
      }

      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await fs.writeFile(resolved, args.content, 'utf-8');
      context.readTracker?.markRead(resolved);

      const lineCount = args.content === '' ? 0 : args.content.split(/\r?\n/).length;
      const bytes = Buffer.byteLength(args.content, 'utf-8');
      const rel = path.relative(context.cwd, resolved) || path.basename(resolved);
      const verb = existed ? 'Overwrote' : 'Created';

      return okResult(`${verb} ${rel} (${lineCount} lines, ${bytes} bytes).`, {
        resolvedPath: resolved,
        existed,
        lineCount,
        bytes,
      });
    },
  };
}

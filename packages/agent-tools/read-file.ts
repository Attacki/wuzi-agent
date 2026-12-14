import fs from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, formatLineNumbers, okResult, truncateOutput } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface ReadFileArgs {
  path: string;
  start_line?: number;
  end_line?: number;
}

function looksBinary(buffer: Uint8Array): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export function createReadFileTool(): ToolDefinition<ReadFileArgs> {
  return {
    name: 'read_file',
    description:
      'Read UTF-8 text content from a file within the workspace. Supports optional 1-based start_line and end_line.',
    access: 'read',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute path inside the workspace.' },
        start_line: { type: 'integer', minimum: 1, description: 'Optional 1-based start line (inclusive).' },
        end_line: { type: 'integer', minimum: 1, description: 'Optional 1-based end line (inclusive).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.path === 'string' ? [args.path] : []),
    async execute(args, context) {
      let resolved: string;
      try {
        resolved = safeResolve(context.cwd, args.path, context.sandboxRoots);
      } catch (err) {
        if (err instanceof PathEscapeError) {
          return errResult(err.message);
        }
        throw err;
      }

      try {
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
          return errResult(`"${args.path}" is a directory; use find_files to list files.`);
        }
      } catch (err) {
        return errResult(`Cannot access "${args.path}": ${(err as Error).message}`);
      }

      const rawBytes = new Uint8Array(await fs.readFile(resolved));
      if (looksBinary(rawBytes)) {
        return errResult(`"${args.path}" appears to be a binary file and cannot be read as text.`);
      }

      const text = new TextDecoder('utf-8').decode(rawBytes);
      const allLines = text === '' ? [] : text.split(/\r?\n/);
      const totalLines = allLines.length;

      const startLine = args.start_line !== undefined ? Math.max(1, Math.floor(args.start_line)) : 1;
      const endLine =
        args.end_line !== undefined ? Math.min(totalLines, Math.floor(args.end_line)) : totalLines;

      if (startLine > endLine && totalLines > 0) {
        return errResult(
          `Invalid line range: start_line (${startLine}) > end_line (${endLine}) for file with ${totalLines} lines.`,
        );
      }

      context.readTracker?.markRead(resolved);

      if (totalLines === 0) {
        return okResult(`File: ${path.relative(context.cwd, resolved) || args.path} (empty, 0 lines)`, {
          resolvedPath: resolved,
          totalLines: 0,
        });
      }

      const slice = allLines.slice(startLine - 1, endLine);
      const formatted = formatLineNumbers(slice, startLine);
      const { text: body, truncated } = truncateOutput(formatted);
      const rel = path.relative(context.cwd, resolved) || path.basename(resolved);
      const header = `File: ${rel} (lines ${startLine}-${endLine} of ${totalLines})`;

      return okResult(`${header}\n${body}`, {
        resolvedPath: resolved,
        totalLines,
        startLine,
        endLine,
        truncated,
      });
    },
  };
}

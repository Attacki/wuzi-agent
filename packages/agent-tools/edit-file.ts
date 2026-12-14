import fs from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, okResult } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface EditFileArgs {
  path: string;
  old_text: string;
  new_text: string;
}

function countExactOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count++;
    pos = idx + needle.length;
  }
  return count;
}

export function createEditFileTool(): ToolDefinition<EditFileArgs> {
  return {
    name: 'edit_file',
    description:
      'Replace an exact, unique text match in an existing file. Requires reading the file via read_file first.',
    access: 'write',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute path inside the workspace.' },
        old_text: { type: 'string', description: 'Exact existing text to replace (must occur exactly once).' },
        new_text: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'old_text', 'new_text'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.path === 'string' ? [args.path] : []),
    async execute(args, context) {
      if (typeof args.old_text !== 'string' || args.old_text.length === 0) {
        return errResult('Argument "old_text" must be a non-empty string.');
      }
      if (typeof args.new_text !== 'string') {
        return errResult('Argument "new_text" must be a string.');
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

      // Enforce read-before-edit invariant when a ReadTracker is attached.
      if (context.readTracker && !context.readTracker.hasRead(resolved)) {
        return errResult(
          `Read-before-edit violation: "${args.path}" must be read with read_file before calling edit_file.`,
        );
      }

      let content: string;
      try {
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
          return errResult(`"${args.path}" is a directory.`);
        }
        content = await fs.readFile(resolved, 'utf-8');
      } catch (err) {
        return errResult(`Cannot read "${args.path}": ${(err as Error).message}`);
      }

      let targetOld = args.old_text;
      let targetNew = args.new_text;
      let count = countExactOccurrences(content, targetOld);

      // Handle Windows CRLF files smoothly when the model supplies LF line endings.
      if (count === 0 && content.includes('\r\n') && !targetOld.includes('\r\n') && targetOld.includes('\n')) {
        const crlfOld = targetOld.replace(/\n/g, '\r\n');
        const crlfCount = countExactOccurrences(content, crlfOld);
        if (crlfCount > 0) {
          targetOld = crlfOld;
          targetNew = targetNew.includes('\r\n') ? targetNew : targetNew.replace(/\n/g, '\r\n');
          count = crlfCount;
        }
      }

      if (count === 0) {
        return errResult(`Target text not found in "${args.path}". Ensure old_text matches the file exactly.`);
      }
      if (count > 1) {
        return errResult(
          `Found ${count} occurrences of old_text in "${args.path}". edit_file requires a unique match; include more surrounding context.`,
        );
      }

      const matchIndex = content.indexOf(targetOld);
      const updated =
        content.slice(0, matchIndex) + targetNew + content.slice(matchIndex + targetOld.length);

      await fs.writeFile(resolved, updated, 'utf-8');
      context.readTracker?.markRead(resolved);

      const startLine = content.slice(0, matchIndex).split(/\r?\n/).length;
      const rel = path.relative(context.cwd, resolved) || path.basename(resolved);

      return okResult(`Edited ${rel} around line ${startLine} (1 unique replacement applied).`, {
        resolvedPath: resolved,
        startLine,
      });
    },
  };
}

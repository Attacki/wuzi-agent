import { normalizeForCompare } from './path.ts';
import type { ReadTracker, ToolOutput } from '../types.ts';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 32_000;

/**
 * Creates a successful tool output payload.
 */
export function okResult(output: string, metadata?: Record<string, unknown>): ToolOutput {
  return {
    success: true,
    output,
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * Creates a failed tool output payload with both `error` and user/model-readable `output`.
 */
export function errResult(error: string, metadata?: Record<string, unknown>): ToolOutput {
  return {
    success: false,
    output: `Error: ${error}`,
    error,
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * Formats lines with 1-based line numbers (`1 | ...`).
 */
export function formatLineNumbers(lines: string[], startLine = 1): string {
  const maxLineNum = startLine + Math.max(lines.length - 1, 0);
  const padWidth = String(maxLineNum).length;
  return lines
    .map((line, idx) => `${String(startLine + idx).padStart(padWidth, ' ')} | ${line}`)
    .join('\n');
}

/**
 * Truncates oversized tool output with a head/tail preview notice.
 */
export function truncateOutput(
  text: string,
  maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const headSize = Math.floor(maxChars * 0.7);
  const tailSize = Math.floor(maxChars * 0.2);
  const omitted = text.length - headSize - tailSize;
  const preview =
    text.slice(0, headSize) +
    `\n\n... [truncated ${omitted} characters of ${text.length} total] ...\n\n` +
    text.slice(text.length - tailSize);
  return { text: preview, truncated: true };
}

/**
 * Default in-memory implementation of `ReadTracker` keyed by platform-normalized resolved paths.
 */
export class InMemoryReadTracker implements ReadTracker {
  private readonly readPaths = new Set<string>();

  markRead(resolvedPath: string): void {
    this.readPaths.add(normalizeForCompare(resolvedPath));
  }

  hasRead(resolvedPath: string): boolean {
    return this.readPaths.has(normalizeForCompare(resolvedPath));
  }

  clear(): void {
    this.readPaths.clear();
  }
}

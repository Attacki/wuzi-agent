import fs from 'node:fs/promises';
import path from 'node:path';

export interface SpillOptions {
  spillDir: string;
  toolCallId: string;
  toolName?: string;
  charThreshold?: number;
  previewHeadChars?: number;
  previewTailChars?: number;
}

export interface SpillResult {
  spilled: boolean;
  content: string;
  filePath?: string;
  originalChars: number;
}

export const DEFAULT_SPILL_CHAR_THRESHOLD = 8_000;

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'tool_result';
}

/**
 * Spills oversized tool outputs to disk and returns a concise head/tail preview
 * pointing to the spilled file path.
 */
export async function spillToolResultIfOversized(
  content: string,
  options: SpillOptions,
): Promise<SpillResult> {
  const threshold = options.charThreshold ?? DEFAULT_SPILL_CHAR_THRESHOLD;
  if (content.length <= threshold) {
    return {
      spilled: false,
      content,
      originalChars: content.length,
    };
  }

  await fs.mkdir(options.spillDir, { recursive: true });
  const fileName = `${sanitizeFileSegment(options.toolCallId)}_${Date.now()}.txt`;
  const filePath = path.join(options.spillDir, fileName);
  await fs.writeFile(filePath, content, 'utf-8');

  const headChars = options.previewHeadChars ?? 1200;
  const tailChars = options.previewTailChars ?? 600;
  const head = content.slice(0, headChars);
  const tail = content.slice(Math.max(headChars, content.length - tailChars));
  const omitted = Math.max(0, content.length - head.length - tail.length);

  const preview = [
    `[Tool output offloaded: ${options.toolName ?? 'tool'} produced ${content.length} chars -> saved to ${filePath}]`,
    head,
    omitted > 0 ? `\n... [${omitted} chars omitted; use read_file on "${filePath}" if needed] ...\n` : '',
    tail,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    spilled: true,
    content: preview,
    filePath,
    originalChars: content.length,
  };
}

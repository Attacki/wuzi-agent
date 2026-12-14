import type { AgentMessage } from '../../types.ts';
import { DEFAULT_SPILL_CHAR_THRESHOLD, spillToolResultIfOversized } from './tool-result-spill.ts';

export interface OffloadManagerOptions {
  spillDir: string;
  singleItemCharThreshold?: number;
  totalToolCharBudget?: number;
  keepRecentToolMessages?: number;
}

export interface OffloadReport {
  messages: AgentMessage[];
  singleItemsOffloaded: number;
  budgetItemsOffloaded: number;
  charsSaved: number;
}

const OFFLOADED_MARKER = '[Tool output offloaded:';
const SHORT_PREVIEW_CHARS = 300;

/**
 * Two-tier offloading for tool result messages:
 * 1. Single-item tier: spills any individual tool output exceeding `singleItemCharThreshold`.
 * 2. Total-budget tier: offloads oldest tool outputs down to short previews when aggregate tool chars exceed `totalToolCharBudget`.
 */
export class OffloadManager {
  private readonly spillDir: string;
  private readonly singleItemCharThreshold: number;
  private readonly totalToolCharBudget: number;
  private readonly keepRecentToolMessages: number;

  constructor(options: OffloadManagerOptions) {
    this.spillDir = options.spillDir;
    this.singleItemCharThreshold = options.singleItemCharThreshold ?? DEFAULT_SPILL_CHAR_THRESHOLD;
    this.totalToolCharBudget = options.totalToolCharBudget ?? 32_000;
    this.keepRecentToolMessages = options.keepRecentToolMessages ?? 2;
  }

  async offload(messages: AgentMessage[]): Promise<OffloadReport> {
    const nextMessages = messages.map((m) => ({ ...m }));
    let singleItemsOffloaded = 0;
    let budgetItemsOffloaded = 0;
    let charsSaved = 0;

    // Tier 1: Single-item oversized spill
    for (let i = 0; i < nextMessages.length; i++) {
      const msg = nextMessages[i]!;
      if (msg.role !== 'tool' || msg.content.startsWith(OFFLOADED_MARKER)) {
        continue;
      }
      if (msg.content.length > this.singleItemCharThreshold) {
        const res = await spillToolResultIfOversized(msg.content, {
          spillDir: this.spillDir,
          toolCallId: msg.toolCallId ?? `msg_${i}`,
          toolName: msg.toolName,
          charThreshold: this.singleItemCharThreshold,
        });
        if (res.spilled) {
          charsSaved += msg.content.length - res.content.length;
          msg.content = res.content;
          msg.metadata = { ...msg.metadata, offloadedPath: res.filePath };
          singleItemsOffloaded++;
        }
      }
    }

    // Tier 2: Total tool-output char budget
    const toolIndices: number[] = [];
    let totalToolChars = 0;
    for (let i = 0; i < nextMessages.length; i++) {
      const msg = nextMessages[i]!;
      if (msg.role === 'tool') {
        toolIndices.push(i);
        totalToolChars += msg.content.length;
      }
    }

    if (totalToolChars > this.totalToolCharBudget) {
      const protectedStart = Math.max(0, toolIndices.length - this.keepRecentToolMessages);
      for (let t = 0; t < protectedStart && totalToolChars > this.totalToolCharBudget; t++) {
        const idx = toolIndices[t]!;
        const msg = nextMessages[idx]!;
        if (msg.content.length <= SHORT_PREVIEW_CHARS + 120) {
          continue;
        }

        const alreadySavedPath =
          typeof msg.metadata?.offloadedPath === 'string' ? msg.metadata.offloadedPath : undefined;

        let savedPath = alreadySavedPath;
        if (!savedPath) {
          const spill = await spillToolResultIfOversized(msg.content, {
            spillDir: this.spillDir,
            toolCallId: msg.toolCallId ?? `budget_${idx}`,
            toolName: msg.toolName,
            charThreshold: SHORT_PREVIEW_CHARS,
            previewHeadChars: SHORT_PREVIEW_CHARS,
            previewTailChars: 120,
          });
          savedPath = spill.filePath;
        }

        const compactPreview =
          `${OFFLOADED_MARKER} ${msg.toolName ?? 'tool'} (${msg.content.length} chars) -> ${savedPath ?? 'offloaded'}]\n` +
          msg.content.slice(0, SHORT_PREVIEW_CHARS) +
          '\n... [compacted for context budget]';

        const delta = msg.content.length - compactPreview.length;
        if (delta > 0) {
          totalToolChars -= delta;
          charsSaved += delta;
          msg.content = compactPreview;
          msg.metadata = { ...msg.metadata, ...(savedPath ? { offloadedPath: savedPath } : {}) };
          budgetItemsOffloaded++;
        }
      }
    }

    return {
      messages: nextMessages,
      singleItemsOffloaded,
      budgetItemsOffloaded,
      charsSaved,
    };
  }
}

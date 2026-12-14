import type { AgentMessage, LLMProvider } from '../../types.ts';
import { OffloadManager } from './offload-manager.ts';
import { summarizeHistory } from './summarizer.ts';
import { TokenCounter } from './token-counter.ts';
import { partitionByTurns } from './turn-partitioner.ts';

export type CompactionStatus =
  | 'not_needed'
  | 'offloaded_only'
  | 'compacted'
  | 'circuit_open'
  | 'no_reduction';

export interface CompactionOutcome {
  status: CompactionStatus;
  messages: AgentMessage[];
  tokensBefore: number;
  tokensAfter: number;
  summaryUsedFallback?: boolean;
  reason?: string;
}

export interface CompactionOrchestratorOptions {
  tokenCounter: TokenCounter;
  offloadManager: OffloadManager;
  maxContextTokens?: number;
  compactThresholdRatio?: number;
  keepRecentTurns?: number;
  maxConsecutiveFailures?: number;
}

/**
 * Master context compaction orchestrator combining:
 * - Token estimation + EMA calibration
 * - Two-tier tool result offload
 * - Turn-based partitioning keeping recent 4 turns
 * - Structured LLM summarization
 * - Circuit breaker protecting against repeated failed/ineffective compactions
 */
export class CompactionOrchestrator {
  readonly tokenCounter: TokenCounter;
  readonly offloadManager: OffloadManager;
  private readonly maxContextTokens: number;
  private readonly compactThresholdRatio: number;
  private readonly keepRecentTurns: number;
  private readonly maxConsecutiveFailures: number;
  private consecutiveFailures = 0;

  constructor(options: CompactionOrchestratorOptions) {
    this.tokenCounter = options.tokenCounter;
    this.offloadManager = options.offloadManager;
    this.maxContextTokens = options.maxContextTokens ?? 64_000;
    this.compactThresholdRatio = options.compactThresholdRatio ?? 0.8;
    this.keepRecentTurns = options.keepRecentTurns ?? 4;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
  }

  isCircuitOpen(): boolean {
    return this.consecutiveFailures >= this.maxConsecutiveFailures;
  }

  getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  resetCircuitBreaker(): void {
    this.consecutiveFailures = 0;
  }

  getThresholdTokens(): number {
    return Math.floor(this.maxContextTokens * this.compactThresholdRatio);
  }

  needsCompaction(messages: AgentMessage[], systemText = ''): boolean {
    return this.tokenCounter.estimateMessages(messages, systemText) >= this.getThresholdTokens();
  }

  async compact(params: {
    messages: AgentMessage[];
    provider: LLMProvider;
    systemText?: string;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<CompactionOutcome> {
    const { messages, provider, systemText = '', force = false, signal } = params;
    const tokensBefore = this.tokenCounter.estimateMessages(messages, systemText);
    const threshold = this.getThresholdTokens();

    if (!force && tokensBefore < threshold) {
      return {
        status: 'not_needed',
        messages,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    if (!force && this.isCircuitOpen()) {
      return {
        status: 'circuit_open',
        messages,
        tokensBefore,
        tokensAfter: tokensBefore,
        reason: `Compaction circuit breaker open after ${this.consecutiveFailures} consecutive failures.`,
      };
    }

    // Stage 1: Two-tier tool result offload
    const offloadResult = await this.offloadManager.offload(messages);
    const tokensAfterOffload = this.tokenCounter.estimateMessages(offloadResult.messages, systemText);

    if (!force && tokensAfterOffload < threshold) {
      this.consecutiveFailures = 0;
      return {
        status: 'offloaded_only',
        messages: offloadResult.messages,
        tokensBefore,
        tokensAfter: tokensAfterOffload,
      };
    }

    // Stage 2: Partition turns, preserving the last N turns (default 4)
    const partitioned = partitionByTurns(offloadResult.messages, this.keepRecentTurns);
    if (partitioned.olderMessages.length === 0) {
      const reduced = tokensAfterOffload < tokensBefore;
      if (reduced) {
        this.consecutiveFailures = 0;
        return {
          status: 'offloaded_only',
          messages: offloadResult.messages,
          tokensBefore,
          tokensAfter: tokensAfterOffload,
        };
      }
      this.consecutiveFailures++;
      return {
        status: 'no_reduction',
        messages: offloadResult.messages,
        tokensBefore,
        tokensAfter: tokensAfterOffload,
        reason: `Only ${partitioned.totalTurns} turn(s) present; cannot partition older turns.`,
      };
    }

    // Stage 3: Summarize older turns
    const sumResult = await summarizeHistory(partitioned.olderMessages, provider, { signal });
    const summaryMessage: AgentMessage = {
      role: 'user',
      content: `[Compacted Earlier Context (${partitioned.olderTurnCount} turns)]\n${sumResult.summary}`,
      timestamp: Date.now(),
      metadata: { isCompactionSummary: true },
    };

    const compactedMessages = [summaryMessage, ...partitioned.recentMessages];
    const tokensAfter = this.tokenCounter.estimateMessages(compactedMessages, systemText);

    // Check reduction & update circuit breaker
    if (sumResult.usedFallback && !force) {
      // Even with fallback, if tokens actually decreased significantly we can accept it,
      // but count model failure toward breaker if summarization failed.
      if (tokensAfter >= tokensBefore) {
        this.consecutiveFailures++;
        return {
          status: 'no_reduction',
          messages: offloadResult.messages,
          tokensBefore,
          tokensAfter: tokensAfterOffload,
          summaryUsedFallback: true,
          reason: sumResult.error ?? 'Compaction did not reduce token usage.',
        };
      }
    }

    if (tokensAfter >= tokensBefore) {
      this.consecutiveFailures++;
      return {
        status: 'no_reduction',
        messages: offloadResult.messages,
        tokensBefore,
        tokensAfter: tokensAfterOffload,
        summaryUsedFallback: sumResult.usedFallback,
        reason: 'Summarized history was not smaller than original history.',
      };
    }

    if (!sumResult.usedFallback) {
      this.consecutiveFailures = 0;
    } else {
      this.consecutiveFailures++;
    }

    return {
      status: 'compacted',
      messages: compactedMessages,
      tokensBefore,
      tokensAfter,
      summaryUsedFallback: sumResult.usedFallback,
    };
  }
}

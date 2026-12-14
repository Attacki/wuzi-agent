import type { AgentMessage, TokenUsage } from '../../types.ts';

export interface TokenCounterOptions {
  emaAlpha?: number;
  initialMultiplier?: number;
  minMultiplier?: number;
  maxMultiplier?: number;
}

const NON_ASCII_REGEX = /[^\x00-\x7F]/;

/**
 * Estimates tokens from character counts with CJK awareness and calibrates via EMA
 * using real provider token usage reports.
 */
export class TokenCounter {
  private readonly emaAlpha: number;
  private readonly minMultiplier: number;
  private readonly maxMultiplier: number;
  private multiplier: number;
  private sampleCount = 0;

  constructor(options: TokenCounterOptions = {}) {
    this.emaAlpha = options.emaAlpha ?? 0.3;
    this.minMultiplier = options.minMultiplier ?? 0.5;
    this.maxMultiplier = options.maxMultiplier ?? 2.5;
    this.multiplier = options.initialMultiplier ?? 1.0;
  }

  getMultiplier(): number {
    return this.multiplier;
  }

  getSampleCount(): number {
    return this.sampleCount;
  }

  /**
   * Raw heuristic estimate before EMA multiplier:
   * ASCII ~ 4 chars/token; non-ASCII (CJK, emoji, etc.) ~ 1.6 chars/token.
   */
  estimateRawText(text: string): number {
    if (!text) {
      return 0;
    }
    let asciiChars = 0;
    let nonAsciiChars = 0;
    for (let i = 0; i < text.length; i++) {
      if (NON_ASCII_REGEX.test(text[i]!)) {
        nonAsciiChars++;
      } else {
        asciiChars++;
      }
    }
    return Math.ceil(asciiChars / 4 + nonAsciiChars / 1.6);
  }

  estimateText(text: string): number {
    const raw = this.estimateRawText(text);
    return Math.ceil(raw * this.multiplier);
  }

  estimateMessage(msg: AgentMessage): number {
    let raw = 6; // role & structural overhead
    raw += this.estimateRawText(msg.content);

    if (msg.thinking) {
      for (const block of msg.thinking) {
        raw += this.estimateRawText(block.thinking);
      }
    }

    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        raw += 8;
        raw += this.estimateRawText(tc.name);
        raw += this.estimateRawText(tc.rawArguments ?? JSON.stringify(tc.arguments));
      }
    }

    if (msg.toolName) {
      raw += this.estimateRawText(msg.toolName);
    }

    return Math.ceil(raw * this.multiplier);
  }

  estimateMessages(messages: AgentMessage[], extraText = ''): number {
    let total = this.estimateText(extraText);
    for (const msg of messages) {
      total += this.estimateMessage(msg);
    }
    return total;
  }

  /**
   * Updates the EMA calibration multiplier based on estimated vs actual input tokens.
   */
  calibrate(estimatedInputTokens: number, usage: Pick<TokenUsage, 'inputTokens'>): number {
    if (estimatedInputTokens <= 0 || usage.inputTokens <= 0) {
      return this.multiplier;
    }
    const rawEstimate = estimatedInputTokens / this.multiplier;
    if (rawEstimate <= 0) {
      return this.multiplier;
    }

    const observedRatio = usage.inputTokens / rawEstimate;
    const clampedRatio = Math.min(this.maxMultiplier, Math.max(this.minMultiplier, observedRatio));

    if (this.sampleCount === 0) {
      this.multiplier = clampedRatio;
    } else {
      this.multiplier = this.emaAlpha * clampedRatio + (1 - this.emaAlpha) * this.multiplier;
    }
    this.multiplier = Math.min(this.maxMultiplier, Math.max(this.minMultiplier, this.multiplier));
    this.sampleCount++;
    return this.multiplier;
  }
}

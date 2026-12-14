import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CompactionOrchestrator,
  OffloadManager,
  TokenCounter,
  partitionByTurns,
  spillToolResultIfOversized,
  type AgentMessage,
  type LLMProvider,
  type ProviderStreamEvent,
} from '../index.ts';

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-context-test-'));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('Context compaction 6-piece suite', () => {
  test('TokenCounter estimates CJK/ASCII tokens and calibrates via EMA', () => {
    const counter = new TokenCounter({ emaAlpha: 0.5 });
    const est = counter.estimateText('Hello 你好世界');
    expect(est).toBeGreaterThan(3);

    // If actual usage is 2x estimated, multiplier moves upward cleanly within bounds.
    const nextMult = counter.calibrate(100, { inputTokens: 200 });
    expect(nextMult).toBeCloseTo(2.0, 2);
    expect(counter.estimateText('Hello 你好世界')).toBeGreaterThan(est);
  });

  test('spillToolResultIfOversized writes oversized content to disk and returns preview', async () => {
    const big = 'A'.repeat(2500) + '\n' + 'Z'.repeat(2500);
    const res = await spillToolResultIfOversized(big, {
      spillDir: tempDir,
      toolCallId: 'call_big',
      toolName: 'read_file',
      charThreshold: 1000,
      previewHeadChars: 100,
      previewTailChars: 100,
    });

    expect(res.spilled).toBe(true);
    expect(res.filePath).toBeDefined();
    expect(res.content).toContain(res.filePath!);
    expect(res.content.length).toBeLessThan(big.length);
    expect(await fs.readFile(res.filePath!, 'utf-8')).toBe(big);
  });

  test('OffloadManager enforces both single-item and total-budget offload tiers', async () => {
    const manager = new OffloadManager({
      spillDir: tempDir,
      singleItemCharThreshold: 2000,
      totalToolCharBudget: 1500,
      keepRecentToolMessages: 1,
    });

    const messages: AgentMessage[] = [
      { role: 'tool', toolCallId: 't1', toolName: 'read_file', content: 'x'.repeat(1000) },
      { role: 'tool', toolCallId: 't2', toolName: 'read_file', content: 'y'.repeat(1000) },
      { role: 'tool', toolCallId: 't3', toolName: 'read_file', content: 'z'.repeat(4000) }, // triggers Tier 1
    ];

    const report = await manager.offload(messages);
    expect(report.singleItemsOffloaded).toBe(1);
    expect(report.budgetItemsOffloaded).toBeGreaterThanOrEqual(1);
    expect(report.charsSaved).toBeGreaterThan(2000);
  });

  test('partitionByTurns keeps last 4 turns intact without breaking tool pairs', () => {
    const messages: AgentMessage[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      messages.push({ role: 'user', content: `q${turn}` });
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `tc_${turn}`, name: 'read_file', arguments: { path: `${turn}.ts` } }],
      });
      messages.push({ role: 'tool', toolCallId: `tc_${turn}`, toolName: 'read_file', content: `r${turn}` });
      messages.push({ role: 'assistant', content: `a${turn}` });
    }

    const part = partitionByTurns(messages, 4);
    expect(part.totalTurns).toBe(6);
    expect(part.olderTurnCount).toBe(2);
    expect(part.recentTurnCount).toBe(4);
    expect(part.recentMessages[0]?.content).toBe('q3');
    expect(part.olderMessages[part.olderMessages.length - 1]?.content).toBe('a2');
  });

  test('CompactionOrchestrator summarizes older turns and trips circuit breaker on repeated failures', async () => {
    const counter = new TokenCounter();
    const orchestrator = new CompactionOrchestrator({
      tokenCounter: counter,
      offloadManager: new OffloadManager({ spillDir: tempDir, singleItemCharThreshold: 50_000, totalToolCharBudget: 50_000 }),
      maxContextTokens: 100,
      compactThresholdRatio: 0.8,
      keepRecentTurns: 2,
      maxConsecutiveFailures: 2,
    });

    const longHistory: AgentMessage[] = [];
    for (let t = 1; t <= 5; t++) {
      longHistory.push({ role: 'user', content: `Turn ${t}: ` + 'detail '.repeat(40) });
      longHistory.push({ role: 'assistant', content: `Reply ${t}: ` + 'analysis '.repeat(40) });
    }

    const okProvider: LLMProvider = {
      name: 'mock:sum',
      type: 'mock',
      async *streamChat(): AsyncIterable<ProviderStreamEvent> {
        yield { type: 'text_delta', delta: '## Goal\nShort summary.' };
        yield { type: 'done' };
      },
    };

    const compacted = await orchestrator.compact({
      messages: longHistory,
      provider: okProvider,
    });
    expect(compacted.status).toBe('compacted');
    expect(compacted.tokensAfter).toBeLessThan(compacted.tokensBefore);
    expect(compacted.messages[0]?.content).toContain('Short summary.');
    // Recent 2 turns (4 messages) + 1 summary message = 5 messages
    expect(compacted.messages).toHaveLength(5);

    // Circuit breaker test when summarizer consistently fails and tokens do not shrink
    const tinyProviderError: LLMProvider = {
      name: 'mock:err',
      type: 'mock',
      async *streamChat(): AsyncIterable<ProviderStreamEvent> {
        yield { type: 'error', error: new Error('rate limited') };
      },
    };
    const tinyHistory: AgentMessage[] = [{ role: 'user', content: 'a'.repeat(500) }];
    await orchestrator.compact({ messages: tinyHistory, provider: tinyProviderError });
    await orchestrator.compact({ messages: tinyHistory, provider: tinyProviderError });
    expect(orchestrator.isCircuitOpen()).toBe(true);

    const gated = await orchestrator.compact({ messages: tinyHistory, provider: okProvider });
    expect(gated.status).toBe('circuit_open');

    orchestrator.resetCircuitBreaker();
    expect(orchestrator.isCircuitOpen()).toBe(false);
  });
});

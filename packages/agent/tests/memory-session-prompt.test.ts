import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PromptBuilder,
  SessionStore,
  loadAgentInstructions,
  repairUnpairedToolCalls,
  type AgentMessage,
} from '../index.ts';

let tempDir: string;
let homeDir: string;
let cwdDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-mem-test-'));
  homeDir = path.join(tempDir, 'home');
  cwdDir = path.join(tempDir, 'project');
  await fs.mkdir(path.join(homeDir, '.wuzi'), { recursive: true });
  await fs.mkdir(cwdDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('AGENTS.md multi-layer instructions loader', () => {
  test('loads user + project AGENTS.md, expands @include up to depth 3, blocks escapes & cycles', async () => {
    await fs.writeFile(path.join(homeDir, '.wuzi', 'AGENTS.md'), 'User global rule.', 'utf-8');

    await fs.mkdir(path.join(cwdDir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(cwdDir, 'AGENTS.md'), 'Project root\n@include docs/l1.md\n@include ../escape.md', 'utf-8');
    await fs.writeFile(path.join(cwdDir, 'docs', 'l1.md'), 'Level 1\n@include l2.md\n@include missing.md', 'utf-8');
    await fs.writeFile(path.join(cwdDir, 'docs', 'l2.md'), 'Level 2\n@include l3.md', 'utf-8');
    await fs.writeFile(path.join(cwdDir, 'docs', 'l3.md'), 'Level 3\n@include l4.md', 'utf-8');
    await fs.writeFile(path.join(cwdDir, 'docs', 'l4.md'), 'Level 4 should not expand', 'utf-8');

    const loaded = await loadAgentInstructions({ cwd: cwdDir, homeDir, maxIncludeDepth: 3 });

    expect(loaded.layers).toHaveLength(2);
    expect(loaded.combinedText).toContain('User global rule.');
    expect(loaded.combinedText).toContain('Level 1');
    expect(loaded.combinedText).toContain('Level 2');
    expect(loaded.combinedText).toContain('Level 3');
    expect(loaded.combinedText).not.toContain('Level 4 should not expand');
    expect(loaded.warnings.some((w) => w.includes('path escape blocked'))).toBe(true);
    expect(loaded.warnings.some((w) => w.includes('max depth (3) exceeded'))).toBe(true);
    expect(loaded.warnings.some((w) => w.includes('unreadable file'))).toBe(true);
  });
});

describe('SessionStore persistence, recovery & cleanup', () => {
  test('recovers from corrupted trailing JSONL line, truncates unpaired tool_use, compacts overflow, and emits long-gap reminder', async () => {
    const store = new SessionStore({ homeDir });
    const oldTime = Date.now() - 5 * 60 * 60 * 1000; // 5 hours ago
    const meta = await store.createSession({
      id: 'sess-recover',
      cwd: cwdDir,
      mode: 'agent',
      now: oldTime,
    });

    await store.appendMessage(meta.id, { role: 'user', content: 'hello' });
    await store.appendMessage(meta.id, {
      role: 'assistant',
      content: 'reading',
      toolCalls: [{ id: 'tc_ok', name: 'read_file', arguments: { path: 'a.ts' } }],
    });
    await store.appendMessage(meta.id, {
      role: 'tool',
      toolCallId: 'tc_ok',
      toolName: 'read_file',
      content: 'ok ' + 'x'.repeat(200),
    });
    // Simulate unpaired tool_use (crashed before tool result written)
    await store.appendMessage(meta.id, {
      role: 'assistant',
      content: 'calling missing tool',
      toolCalls: [{ id: 'tc_dangling', name: 'write_file', arguments: {} }],
    });

    // Reset updatedAt back to oldTime & append corrupted trailing JSONL line
    await store.writeMetaAtomic({ ...meta, updatedAt: oldTime });
    await fs.appendFile(store.getMessagesPath(meta.id), '{"role":"user","content":"truncated\n', 'utf-8');

    const restored = await store.loadSession(meta.id, {
      maxContextTokens: 20,
      longGapMs: 2 * 60 * 60 * 1000,
      onTokenOverflow: async (msgs) => msgs.slice(-1),
    });

    expect(restored.droppedCorruptedTailLine).toBe(true);
    expect(restored.truncatedUnpairedToolCalls).toBe(1);
    expect(restored.compactedOnRestore).toBe(true);
    expect(restored.longGapReminder).not.toBeNull();
    expect(restored.longGapReminder).toContain('resumed after');
  });

  test('repairUnpairedToolCalls removes partial tool_use batches cleanly', () => {
    const msgs: AgentMessage[] = [
      { role: 'tool', toolCallId: 'orphan', content: 'bad' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 't1', name: 'a', arguments: {} },
          { id: 't2', name: 'b', arguments: {} },
        ],
      },
      { role: 'tool', toolCallId: 't1', content: 'only one of two' },
    ];
    const repaired = repairUnpairedToolCalls(msgs);
    expect(repaired.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(repaired.truncatedCount).toBe(3);
  });

  test('cleanupExpiredSessions deletes sessions older than 30 days on startup', async () => {
    const store = new SessionStore({ homeDir });
    const now = Date.now();
    const days35Ago = now - 35 * 24 * 60 * 60 * 1000;
    const days5Ago = now - 5 * 24 * 60 * 60 * 1000;

    await store.createSession({ id: 'old-session', cwd: cwdDir, mode: 'agent', now: days35Ago });
    await store.createSession({ id: 'fresh-session', cwd: cwdDir, mode: 'agent', now: days5Ago });

    const removed = await store.cleanupExpiredSessions(30, now);
    expect(removed).toEqual(['old-session']);
    const remaining = await store.listSessions();
    expect(remaining.map((m) => m.id)).toEqual(['fresh-session']);
  });
});

describe('PromptBuilder', () => {
  test('places 7 cacheable coding segments first, followed by env, history, and tail mode reminder', () => {
    const builder = new PromptBuilder();
    const built = builder.build({
      mode: 'plan',
      cwd: cwdDir,
      instructionsText: 'Use strict types.',
      messages: [{ role: 'user', content: 'Plan the feature' }],
      longGapReminder: 'Long gap elapsed.',
    });

    expect(built.systemSegments).toHaveLength(8);
    for (let i = 0; i < 7; i++) {
      expect(built.systemSegments[i]!.cacheable).toBe(true);
      expect(built.systemSegments[i]!.id.startsWith(`0${i + 1}_`)).toBe(true);
    }
    expect(built.systemSegments[7]!.id).toBe('env_and_instructions');
    expect(built.systemSegments[7]!.cacheable).toBe(false);
    expect(built.systemSegments[7]!.content).toContain('Use strict types.');

    expect(built.messages[0]!.content).toContain('Plan the feature');
    expect(built.messages[0]!.content).toContain('Active Mode: PLAN');
    expect(built.messages[0]!.content).toContain('Long gap elapsed.');
  });
});

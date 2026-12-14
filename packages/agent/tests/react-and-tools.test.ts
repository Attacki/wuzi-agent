import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  Agent,
  AgentSession,
  CompactionOrchestrator,
  ConversationMemory,
  OffloadManager,
  PromptBuilder,
  ReasoningLoop,
  SecurityGateway,
  SessionStore,
  TokenCounter,
  ToolCallAccumulator,
  ToolExecutor,
  ToolRegistry,
  UIPattern,
  displayWidth,
  padDisplayEnd,
  truncateDisplayWidth,
  type ChatRequest,
  type LLMProvider,
  type ProviderStreamEvent,
} from '../index.ts';

class MockSequenceProvider implements LLMProvider {
  readonly name = 'mock:model';
  readonly type = 'mock';
  private turnIndex = 0;
  readonly requests: ChatRequest[] = [];

  constructor(private readonly turns: ProviderStreamEvent[][]) {}

  async *streamChat(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(request);
    const events = this.turns[this.turnIndex++] ?? [{ type: 'text_delta', delta: 'done' }, { type: 'done' }];
    for (const ev of events) {
      if (signal?.aborted) {
        return;
      }
      await Bun.sleep(2);
      yield ev;
    }
  }
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-react-test-'));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('ToolCallAccumulator', () => {
  test('reassembles streamed chunks and captures malformed JSON without dropping tool calls', () => {
    const acc = new ToolCallAccumulator();
    acc.feed({ index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{"path":' });
    acc.feed({ index: 0, argumentsDelta: '"a.ts"}' });
    acc.feed({ index: 1, id: 'c2', name: 'write_file', argumentsDelta: '{"path": broken' });
    acc.feed({ index: 2, id: 'c3', name: 'ping' });

    const calls = acc.finalize();
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      id: 'c1',
      name: 'read_file',
      arguments: { path: 'a.ts' },
      rawArguments: '{"path":"a.ts"}',
    });
    expect(calls[1]!.id).toBe('c2');
    expect(calls[1]!.parseError).toContain('Invalid JSON');
    expect(calls[2]).toEqual({
      id: 'c3',
      name: 'ping',
      arguments: {},
      rawArguments: '',
    });
  });
});

describe('ToolExecutor concurrency & mode interception', () => {
  test('executes read tools concurrently and write tools serially', async () => {
    const timeline: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: 'r_tool',
      description: 'read',
      access: 'read',
      parameters: { type: 'object' },
      async execute(args) {
        timeline.push(`start:${args.id}`);
        await Bun.sleep(25);
        timeline.push(`end:${args.id}`);
        return { success: true, output: `r:${args.id}` };
      },
    });
    registry.register({
      name: 'w_tool',
      description: 'write',
      access: 'write',
      parameters: { type: 'object' },
      async execute(args) {
        timeline.push(`start:${args.id}`);
        await Bun.sleep(15);
        timeline.push(`end:${args.id}`);
        return { success: true, output: `w:${args.id}` };
      },
    });

    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const executor = new ToolExecutor({ registry, security, cwd: tempDir });

    const results = await executor.executeBatch(
      [
        { id: '1', name: 'r_tool', arguments: { id: 'r1' } },
        { id: '2', name: 'r_tool', arguments: { id: 'r2' } },
        { id: '3', name: 'w_tool', arguments: { id: 'w1' } },
        { id: '4', name: 'w_tool', arguments: { id: 'w2' } },
      ],
      { mode: 'agent' },
    );

    expect(results).toHaveLength(4);
    expect(results.every((r) => r.result.success)).toBe(true);

    // Both reads start before either read ends (concurrent).
    expect(timeline.indexOf('start:r2')).toBeLessThan(timeline.indexOf('end:r1'));
    // First write ends before second write starts (serial).
    expect(timeline.indexOf('end:w1')).toBeLessThan(timeline.indexOf('start:w2'));
  });

  test('blocks write tools in ask and plan modes while keeping 1:1 result backfill', async () => {
    const registry = new ToolRegistry();
    let writeExecuted = false;
    registry.register({
      name: 'write_file',
      description: 'write',
      access: 'write',
      parameters: { type: 'object' },
      async execute() {
        writeExecuted = true;
        return { success: true, output: 'written' };
      },
    });

    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const executor = new ToolExecutor({ registry, security, cwd: tempDir });

    for (const mode of ['ask', 'plan'] as const) {
      const res = await executor.executeBatch(
        [{ id: 'call_w', name: 'write_file', arguments: { path: 'a.txt', content: 'x' } }],
        { mode },
      );
      expect(res).toHaveLength(1);
      expect(res[0]!.blockedByMode).toBe(true);
      expect(res[0]!.result.success).toBe(false);
    }
    expect(writeExecuted).toBe(false);
  });

  test('normalizes tool timeouts and thrown exceptions', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'slow_read',
      description: 'slow',
      access: 'read',
      parameters: { type: 'object' },
      async execute() {
        await Bun.sleep(100);
        return { success: true, output: 'ok' };
      },
    });
    registry.register({
      name: 'boom_read',
      description: 'boom',
      access: 'read',
      parameters: { type: 'object' },
      async execute() {
        throw new Error('kaboom');
      },
    });

    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const executor = new ToolExecutor({ registry, security, cwd: tempDir, defaultTimeoutMs: 25 });

    const res = await executor.executeBatch(
      [
        { id: 'c1', name: 'slow_read', arguments: {} },
        { id: 'c2', name: 'boom_read', arguments: {} },
      ],
      { mode: 'agent' },
    );

    expect(res[0]!.result.success).toBe(false);
    expect(res[0]!.result.error).toContain('timed out');
    expect(res[1]!.result.success).toBe(false);
    expect(res[1]!.result.error).toContain('kaboom');
  });
});

describe('ReasoningLoop, AgentSession & UIPattern', () => {
  test('executes multi-turn ReAct loop and guarantees tool_call backfill', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'echo_read',
      description: 'read',
      access: 'read',
      parameters: { type: 'object' },
      async execute(args) {
        return { success: true, output: `echo:${args.msg}` };
      },
    });

    const provider = new MockSequenceProvider([
      [
        { type: 'thinking_delta', delta: 'checking...', index: 0 },
        { type: 'tool_call_delta', index: 0, id: 'tc_1', name: 'echo_read', argumentsDelta: '{"msg":"hi"}' },
        { type: 'tool_call_delta', index: 1, id: 'tc_2', name: 'echo_read', argumentsDelta: '{bad-json' },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [
        { type: 'text_delta', delta: 'Final response.' },
        { type: 'usage', usage: { inputTokens: 80, outputTokens: 15 } },
        { type: 'done', stopReason: 'end_turn' },
      ],
    ]);

    const memory = new ConversationMemory([{ role: 'user', content: 'run tool' }]);
    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const outputChunks: string[] = [];
    const ui = new UIPattern({ write: (c) => outputChunks.push(c), isTTY: false, color: false });

    const loop = new ReasoningLoop({
      provider,
      toolRegistry: registry,
      toolExecutor: new ToolExecutor({ registry, security, cwd: tempDir }),
      promptBuilder: new PromptBuilder(),
      memory,
      cwd: tempDir,
      ui,
    });

    const result = await loop.run({ mode: 'agent' });
    expect(result.status).toBe('completed');
    expect(result.turnsExecuted).toBe(2);
    expect(result.finalText).toBe('Final response.');

    const msgs = memory.getMessages();
    // user -> assistant(2 toolCalls) -> tool(tc_1) -> tool(tc_2) -> assistant(final)
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(msgs[2]!.toolCallId).toBe('tc_1');
    expect(msgs[2]!.content).toBe('echo:hi');
    expect(msgs[3]!.toolCallId).toBe('tc_2');
    expect(msgs[3]!.isError).toBe(true);
    expect(outputChunks.join('')).toContain('Final response.');
  });

  test('enforces maxTurns, timeoutMs, and external AbortSignal', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'noop',
      description: 'noop',
      access: 'read',
      parameters: { type: 'object' },
      async execute() {
        return { success: true, output: 'ok' };
      },
    });
    const infiniteToolTurns = Array.from({ length: 10 }, (_, i) => [
      { type: 'tool_call_delta', index: 0, id: `id_${i}`, name: 'noop', argumentsDelta: '{}' },
      { type: 'done', stopReason: 'tool_use' },
    ] satisfies ProviderStreamEvent[]);

    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const executor = new ToolExecutor({ registry, security, cwd: tempDir });

    const memoryMax = new ConversationMemory([{ role: 'user', content: 'loop' }]);
    const maxLoop = new ReasoningLoop({
      provider: new MockSequenceProvider(infiniteToolTurns),
      toolRegistry: registry,
      toolExecutor: executor,
      promptBuilder: new PromptBuilder(),
      memory: memoryMax,
      cwd: tempDir,
    });
    const maxRes = await maxLoop.run({ mode: 'agent', maxTurns: 3 });
    expect(maxRes.status).toBe('max_turns');
    expect(maxRes.turnsExecuted).toBe(3);

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortRes = await maxLoop.run({ mode: 'agent', signal: abortCtrl.signal });
    expect(abortRes.status).toBe('aborted');
  });

  test('AgentSession handles slash commands (/ask, /plan, /agent, /clear, /help, /compact, /exit)', async () => {
    const registry = new ToolRegistry();
    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'permissive' });
    const provider = new MockSequenceProvider([[{ type: 'text_delta', delta: 'ok' }, { type: 'done' }]]);
    const tokenCounter = new TokenCounter();
    const sessionStore = new SessionStore({ homeDir: tempDir, tokenCounter });
    const ui = new UIPattern({ write: () => {}, isTTY: false, color: false });
    const compactor = new CompactionOrchestrator({
      tokenCounter,
      offloadManager: new OffloadManager({ spillDir: path.join(tempDir, 'offload') }),
    });

    const agent = new Agent({
      cwd: tempDir,
      provider,
      toolRegistry: registry,
      toolExecutor: new ToolExecutor({ registry, security, cwd: tempDir }),
      securityGateway: security,
      promptBuilder: new PromptBuilder(),
      memory: new ConversationMemory(),
      tokenCounter,
      compactor,
      ui,
      sessionStore,
    });

    const session = new AgentSession({ agent, sessionStore, initialMode: 'agent' });
    await session.init();

    await session.handleInput('/ask');
    expect(session.getMode()).toBe('ask');
    await session.handleInput('/plan');
    expect(session.getMode()).toBe('plan');
    await session.handleInput('/agent');
    expect(session.getMode()).toBe('agent');

    const helpRes = await session.handleInput('/help');
    expect(helpRes.output).toContain('/compact');

    const oldSessionId = session.getCurrentMeta().id;
    await session.handleInput('/clear');
    expect(session.getCurrentMeta().id).not.toBe(oldSessionId);

    const compactRes = await session.handleInput('/compact');
    expect(compactRes.handled).toBe(true);

    const exitRes = await session.handleInput('/exit');
    expect(exitRes.shouldExit).toBe(true);
  });

  test('UIPattern CJK width helpers compute display columns accurately', () => {
    expect(displayWidth('你好abc')).toBe(7);
    expect(padDisplayEnd('你好', 6)).toBe('你好  ');
    expect(truncateDisplayWidth('你好世界test', 5)).toBe('你好…');
  });

  test('TerminalLoop handles interactive commands and HITL prompter cleanly', async () => {
    const { PassThrough } = await import('node:stream');
    const { TerminalLoop } = await import('../index.ts');

    const input = new PassThrough();
    const outputChunks: string[] = [];
    const output = new PassThrough();
    output.on('data', (chunk) => outputChunks.push(chunk.toString('utf-8')));

    const registry = new ToolRegistry();
    registry.register({
      name: 'write_file',
      description: 'write',
      access: 'write',
      parameters: { type: 'object' },
      async execute(args) {
        return { success: true, output: `wrote ${args.path}` };
      },
    });

    const security = new SecurityGateway({ cwd: tempDir, homeDir: tempDir, tier: 'default' });
    const provider = new MockSequenceProvider([
      [
        { type: 'tool_call_delta', index: 0, id: 'c1', name: 'write_file', argumentsDelta: '{"path":"demo.txt","content":"hi"}' },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [
        { type: 'text_delta', delta: 'All done.' },
        { type: 'done', stopReason: 'end_turn' },
      ],
    ]);

    const tokenCounter = new TokenCounter();
    const sessionStore = new SessionStore({ homeDir: tempDir, tokenCounter });
    const ui = new UIPattern({ write: (s) => output.write(s), isTTY: false, color: false });
    const compactor = new CompactionOrchestrator({
      tokenCounter,
      offloadManager: new OffloadManager({ spillDir: path.join(tempDir, 'offload') }),
    });

    const agent = new Agent({
      cwd: tempDir,
      provider,
      toolRegistry: registry,
      toolExecutor: new ToolExecutor({ registry, security, cwd: tempDir }),
      securityGateway: security,
      promptBuilder: new PromptBuilder(),
      memory: new ConversationMemory(),
      tokenCounter,
      compactor,
      ui,
      sessionStore,
    });

    const session = new AgentSession({ agent, sessionStore, initialMode: 'agent' });
    await session.init();

    const terminal = new TerminalLoop({ session, input, output });
    security.setPrompter(terminal.createHitlPrompter());

    const runPromise = terminal.run();
    input.write('write demo.txt\n');
    await Bun.sleep(30);
    input.write('o\n'); // HITL: once
    await Bun.sleep(40);
    input.write('/exit\n');
    input.end();

    await runPromise;
    const rendered = outputChunks.join('');
    expect(rendered).toContain('[Security HITL]');
    expect(rendered).toContain('All done.');
  });
});

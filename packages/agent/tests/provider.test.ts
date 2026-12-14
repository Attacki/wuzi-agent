import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AnthropicProvider,
  ConfigError,
  OpenAiCompatibleProvider,
  ProviderRegistry,
  createProvider,
  loadConfig,
  parseSseStream,
  runConfigOnboarding,
  toAnthropicMessages,
  toAnthropicSystemBlocks,
  type ProviderStreamEvent,
} from '../index.ts';

function streamFromChunks(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

let tempDir: string;
let homeDir: string;
let cwdDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-provider-test-'));
  homeDir = path.join(tempDir, 'home');
  cwdDir = path.join(tempDir, 'project');
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(cwdDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('3-layer YAML config & onboarding', () => {
  test('reports allMissing when no config files exist', async () => {
    const loaded = await loadConfig({ cwd: cwdDir, homeDir, env: {} });
    expect(loaded.allMissing).toBe(true);
    expect(loaded.loadedFiles).toEqual([]);
  });

  test('deep merges global < project < user-config and interpolates env vars', async () => {
    await fs.mkdir(path.join(homeDir, '.wuzi'), { recursive: true });
    await fs.mkdir(path.join(cwdDir, '.wuzi'), { recursive: true });

    await fs.writeFile(
      path.join(homeDir, '.wuzi', 'config.yaml'),
      [
        'provider:',
        '  type: openai',
        '  model: gpt-4o-mini',
        '  api_key: ${TEST_API_KEY}',
        'security:',
        '  tier: strict',
        '  blacklist_commands:',
        '    - danger',
      ].join('\n'),
    );

    await fs.writeFile(
      path.join(cwdDir, '.wuzi', 'config.yaml'),
      ['provider:', '  model: gpt-4o', 'max_turns: 20'].join('\n'),
    );

    await fs.writeFile(
      path.join(cwdDir, '.wuzi', 'user-config.yaml'),
      ['security:', '  tier: default'].join('\n'),
    );

    const loaded = await loadConfig({
      cwd: cwdDir,
      homeDir,
      env: { TEST_API_KEY: 'sk-test-env-value' },
      strictEnv: true,
    });

    expect(loaded.allMissing).toBe(false);
    expect(loaded.loadedFiles.length).toBe(3);
    expect(loaded.config.provider.type).toBe('openai');
    expect(loaded.config.provider.model).toBe('gpt-4o');
    expect(loaded.config.provider.api_key).toBe('sk-test-env-value');
    expect(loaded.config.max_turns).toBe(20);
    expect(loaded.config.security?.tier).toBe('default');
    expect(loaded.config.security?.blacklist_commands).toEqual(['danger']);
  });

  test('throws ConfigError in strictEnv mode when referenced env var is missing', async () => {
    await fs.mkdir(path.join(cwdDir, '.wuzi'), { recursive: true });
    await fs.writeFile(
      path.join(cwdDir, '.wuzi', 'config.yaml'),
      ['provider:', '  type: anthropic', '  model: claude-sonnet-4-20250514', '  api_key: ${UNSET_SECRET}'].join('\n'),
    );

    await expect(
      loadConfig({ cwd: cwdDir, homeDir, env: {}, strictEnv: true }),
    ).rejects.toThrow(ConfigError);
  });

  test('interactive onboarding saves ${ENV_NAME} placeholder without hardcoding secrets', async () => {
    const answers = ['anthropic', '', 'claude-sonnet-4-20250514', 'MY_CLAUDE_KEY', 'default', 'project'];
    let idx = 0;
    const res = await runConfigOnboarding({
      cwd: cwdDir,
      homeDir,
      ask: async () => answers[idx++] ?? '',
      writeLine: () => {},
    });

    const content = await fs.readFile(res.savedPath, 'utf-8');
    expect(content).toContain('${MY_CLAUDE_KEY}');
    expect(content).toContain('type: anthropic');
  });
});

describe('SSE parser & providers', () => {
  test('parseSseStream handles split multi-byte UTF-8 chunks', async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('data: {"text":"你好世界"}\n\n');
    const part1 = bytes.slice(0, 17); // splits inside UTF-8 bytes
    const part2 = bytes.slice(17);

    const events = [];
    for await (const evt of parseSseStream(streamFromChunks([part1, part2]))) {
      events.push(evt);
    }
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data)).toEqual({ text: '你好世界' });
  });

  test('OpenAiCompatibleProvider streams text, tool calls, usage, and warns when thinking is set', async () => {
    const warnings: string[] = [];
    let capturedBody: Record<string, unknown> = {};

    const sseBody = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30}}\n\n',
      'data: [DONE]\n\n',
    ];

    const provider = createProvider(
      {
        type: 'openai',
        base_url: 'https://api.example.com/v1',
        model: 'gpt-4o',
        api_key: 'test-token',
        thinking: { enabled: true, budget_tokens: 1024 },
      },
      {
        onWarning: (msg) => warnings.push(msg),
        fetchFn: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body));
          return new Response(streamFromChunks(sseBody), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      },
    );

    expect(provider).toBeInstanceOf(OpenAiCompatibleProvider);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(capturedBody.thinking).toBeUndefined();

    const events: ProviderStreamEvent[] = [];
    for await (const ev of provider.streamChat({
      systemSegments: [{ id: '01', content: 'sys', cacheable: true }],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      thinking: { enabled: true, budgetTokens: 1024 },
    })) {
      events.push(ev);
    }

    expect(capturedBody.thinking).toBeUndefined();
    expect(events.some((e) => e.type === 'text_delta' && e.delta === 'Hello ')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call_delta' && e.name === 'read_file')).toBe(true);
    expect(events.some((e) => e.type === 'usage' && e.usage.inputTokens === 120)).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'done', stopReason: 'tool_calls' });
  });

  test('AnthropicProvider enables thinking, prompt caching, and streams thinking + signature + tool_use', async () => {
    let capturedBody: Record<string, unknown> = {};

    const sseBody = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_creation_input_tokens":200,"cache_read_input_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done."}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"x.ts\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];

    const provider = createProvider(
      {
        type: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        api_key: 'test-anthropic-token',
        temperature: 0.3,
        max_tokens: 2048,
        thinking: { enabled: true, budget_tokens: 4096 },
      },
      {
        fetchFn: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body));
          return new Response(streamFromChunks(sseBody), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      },
    );

    expect(provider).toBeInstanceOf(AnthropicProvider);

    const events: ProviderStreamEvent[] = [];
    for await (const ev of provider.streamChat({
      systemSegments: [
        { id: '01', content: 'stable 1', cacheable: true },
        { id: '07', content: 'stable 7', cacheable: true },
        { id: 'env', content: 'dynamic env', cacheable: false },
      ],
      messages: [{ role: 'user', content: 'read x.ts' }],
      tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }],
    })) {
      events.push(ev);
    }

    // Thinking budget adjusts max_tokens > budget_tokens and omits temperature.
    expect(capturedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    expect(capturedBody.temperature).toBeUndefined();
    expect(Number(capturedBody.max_tokens)).toBeGreaterThan(4096);

    // Prompt caching attached on last cacheable system block and last tool.
    const sysBlocks = toAnthropicSystemBlocks([
      { id: '01', content: 'stable 1', cacheable: true },
      { id: '07', content: 'stable 7', cacheable: true },
      { id: 'env', content: 'dynamic env', cacheable: false },
    ]);
    expect(sysBlocks[0]?.cache_control).toBeUndefined();
    expect(sysBlocks[1]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(sysBlocks[2]?.cache_control).toBeUndefined();

    expect(events.some((e) => e.type === 'thinking_delta' && e.delta === 'step 1')).toBe(true);
    expect(events.some((e) => e.type === 'thinking_signature' && e.signature === 'sig_abc')).toBe(true);
    expect(events.some((e) => e.type === 'text_delta' && e.delta === 'Done.')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call_delta' && e.id === 'toolu_1')).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'usage' &&
          e.usage.cacheCreationTokens === 200 &&
          e.usage.outputTokens === 45,
      ),
    ).toBe(true);

    // Multi-turn thinking+signature preservation check
    const converted = toAnthropicMessages([
      {
        role: 'assistant',
        content: 'Calling tool',
        thinking: [{ thinking: 'step 1', signature: 'sig_abc' }],
        toolCalls: [{ id: 'toolu_1', name: 'read_file', arguments: { path: 'x.ts' } }],
      },
      {
        role: 'tool',
        toolCallId: 'toolu_1',
        toolName: 'read_file',
        content: 'file content',
      },
    ]);
    expect(converted).toHaveLength(2);
    expect(converted[0]?.content[0]).toEqual({
      type: 'thinking',
      thinking: 'step 1',
      signature: 'sig_abc',
    });
    expect(converted[1]?.role).toBe('user');
    expect(converted[1]?.content[0]?.type).toBe('tool_result');
  });

  test('ProviderRegistry supports custom provider registration', () => {
    const reg = new ProviderRegistry();
    expect(reg.listTypes()).toContain('openai');
    expect(reg.listTypes()).toContain('anthropic');

    reg.register('custom', (cfg) => ({
      name: `custom:${cfg.model}`,
      type: 'custom',
      async *streamChat() {
        yield { type: 'text_delta', delta: 'ok' };
        yield { type: 'done' };
      },
    }));

    const custom = createProvider({ type: 'custom', model: 'm1' }, { registry: reg });
    expect(custom.name).toBe('custom:m1');
  });
});

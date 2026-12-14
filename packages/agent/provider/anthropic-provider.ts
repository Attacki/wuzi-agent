import type {
  AgentMessage,
  ChatRequest,
  LLMProvider,
  ProviderConfig,
  ProviderStreamEvent,
} from '../types.ts';
import { parseSseStream } from './sse.ts';
import type { ProviderFetchFn } from './openai-provider.ts';

function buildAnthropicEndpoint(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, '');
  if (cleaned.endsWith('/messages')) {
    return cleaned;
  }
  if (cleaned.endsWith('/v1')) {
    return `${cleaned}/messages`;
  }
  return `${cleaned}/v1/messages`;
}

/**
 * Formats system segments with Anthropic `cache_control: { type: 'ephemeral' }`
 * mounted on the boundary of the stable `cacheable: true` prefix.
 */
export function toAnthropicSystemBlocks(
  systemSegments: ChatRequest['systemSegments'],
): Array<Record<string, unknown>> {
  let lastCacheableIdx = -1;
  for (let i = 0; i < systemSegments.length; i++) {
    if (systemSegments[i]!.cacheable) {
      lastCacheableIdx = i;
    }
  }

  return systemSegments
    .filter((s) => s.content.trim().length > 0)
    .map((segment, idx) => {
      const block: Record<string, unknown> = {
        type: 'text',
        text: segment.content,
      };
      if (idx === lastCacheableIdx) {
        block.cache_control = { type: 'ephemeral' };
      }
      return block;
    });
}

/**
 * Converts canonical messages into Anthropic `/v1/messages` format,
 * merging consecutive same-role messages (e.g., multiple `tool_result` blocks in one `user` turn)
 * and preserving `thinking` + `signature` blocks on assistant turns.
 */
export function toAnthropicMessages(
  messages: AgentMessage[],
): Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> {
  const out: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  const pushBlocks = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) {
      return;
    }
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      pushBlocks('user', [{ type: 'text', text: msg.content }]);
    } else if (msg.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.thinking) {
        for (const t of msg.thinking) {
          if (t.thinking) {
            blocks.push({
              type: 'thinking',
              thinking: t.thinking,
              ...(t.signature ? { signature: t.signature } : {}),
            });
          }
        }
      }
      if (msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          });
        }
      }
      pushBlocks('assistant', blocks);
    } else if (msg.role === 'tool') {
      pushBlocks('user', [
        {
          type: 'tool_result',
          tool_use_id: msg.toolCallId ?? '',
          content: msg.content,
          ...(msg.isError ? { is_error: true } : {}),
        },
      ]);
    }
  }

  return out;
}

/**
 * Anthropic Messages SSE provider with Extended Thinking and Prompt Caching support.
 */
export class AnthropicProvider implements LLMProvider {
  readonly name: string;
  readonly type = 'anthropic';
  private readonly config: ProviderConfig;
  private readonly fetchFn: ProviderFetchFn;

  constructor(config: ProviderConfig, options: { fetchFn?: ProviderFetchFn } = {}) {
    this.config = config;
    this.name = `anthropic:${config.model}`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *streamChat(
    request: ChatRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderStreamEvent> {
    const apiKey = this.config.api_key;
    if (!apiKey) {
      yield {
        type: 'error',
        error: new Error(
          'Missing API key for Anthropic provider. Configure provider.api_key (e.g. "${ANTHROPIC_API_KEY}") and set the env var.',
        ),
      };
      return;
    }

    const endpoint = buildAnthropicEndpoint(this.config.base_url ?? 'https://api.anthropic.com');
    const thinkingEnabled = request.thinking?.enabled ?? this.config.thinking?.enabled ?? false;
    const budgetTokens =
      request.thinking?.budgetTokens ?? this.config.thinking?.budget_tokens ?? 4096;

    let maxTokens = request.maxTokens ?? this.config.max_tokens ?? 8192;
    if (thinkingEnabled && maxTokens <= budgetTokens) {
      maxTokens = budgetTokens + 2048;
    }

    const toolsPayload: Array<Record<string, unknown>> = request.tools.map((tool, idx) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
      ...(idx === request.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: maxTokens,
      stream: true,
      system: toAnthropicSystemBlocks(request.systemSegments),
      messages: toAnthropicMessages(request.messages),
      ...(toolsPayload.length > 0 ? { tools: toolsPayload } : {}),
    };

    if (thinkingEnabled) {
      body.thinking = {
        type: 'enabled',
        budget_tokens: budgetTokens,
      };
    } else {
      const temp = request.temperature ?? this.config.temperature;
      if (temp !== undefined) {
        body.temperature = temp;
      }
    }

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          ...(this.config.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      yield { type: 'error', error: err as Error };
      return;
    }

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => '');
      yield {
        type: 'error',
        error: new Error(`Anthropic API error (${response.status}): ${errText || response.statusText}`),
      };
      return;
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheCreationTokens: number | undefined;
    let cacheReadTokens: number | undefined;
    let stopReason: string | undefined;

    // Tracks block index -> whether it's a tool_use block and its ordinal tool index
    const blockTypes = new Map<number, string>();
    let nextToolIndex = 0;
    const toolIndexMap = new Map<number, number>();

    try {
      for await (const sse of parseSseStream(response.body)) {
        const trimmed = sse.data.trim();
        if (!trimmed) {
          continue;
        }
        const payload = JSON.parse(trimmed) as Record<string, any>;
        const eventType = sse.event ?? payload.type;

        if (eventType === 'message_start') {
          const usage = payload.message?.usage;
          if (usage) {
            inputTokens = usage.input_tokens ?? 0;
            cacheCreationTokens = usage.cache_creation_input_tokens;
            cacheReadTokens = usage.cache_read_input_tokens;
          }
        } else if (eventType === 'content_block_start') {
          const blockIdx = payload.index as number;
          const block = payload.content_block as Record<string, unknown> | undefined;
          const bType = String(block?.type ?? '');
          blockTypes.set(blockIdx, bType);

          if (bType === 'tool_use') {
            const toolIdx = nextToolIndex++;
            toolIndexMap.set(blockIdx, toolIdx);
            yield {
              type: 'tool_call_delta',
              index: toolIdx,
              id: String(block?.id ?? ''),
              name: String(block?.name ?? ''),
            };
          }
        } else if (eventType === 'content_block_delta') {
          const blockIdx = payload.index as number;
          const delta = payload.delta as Record<string, unknown> | undefined;
          const dType = String(delta?.type ?? '');

          if (dType === 'thinking_delta' && typeof delta?.thinking === 'string') {
            yield { type: 'thinking_delta', delta: delta.thinking, index: blockIdx };
          } else if (dType === 'signature_delta' && typeof delta?.signature === 'string') {
            yield { type: 'thinking_signature', signature: delta.signature, index: blockIdx };
          } else if (dType === 'text_delta' && typeof delta?.text === 'string') {
            yield { type: 'text_delta', delta: delta.text };
          } else if (dType === 'input_json_delta' && typeof delta?.partial_json === 'string') {
            const toolIdx = toolIndexMap.get(blockIdx) ?? 0;
            yield {
              type: 'tool_call_delta',
              index: toolIdx,
              argumentsDelta: delta.partial_json,
            };
          }
        } else if (eventType === 'message_delta') {
          if (payload.delta?.stop_reason) {
            stopReason = String(payload.delta.stop_reason);
          }
          if (payload.usage?.output_tokens !== undefined) {
            outputTokens = payload.usage.output_tokens;
          }
        } else if (eventType === 'error') {
          const msg = payload.error?.message ?? JSON.stringify(payload);
          yield { type: 'error', error: new Error(`Anthropic stream error: ${msg}`) };
          return;
        }
      }

      yield {
        type: 'usage',
        usage: {
          inputTokens,
          outputTokens,
          ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        },
      };
      yield { type: 'done', stopReason };
    } catch (err) {
      yield { type: 'error', error: err as Error };
    }
  }
}

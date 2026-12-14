import type {
  AgentMessage,
  ChatRequest,
  LLMProvider,
  ProviderConfig,
  ProviderStreamEvent,
} from '../types.ts';
import { parseSseStream } from './sse.ts';

export type ProviderFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenAiProviderOptions {
  fetchFn?: ProviderFetchFn;
  onWarning?: (message: string) => void;
}

function buildOpenAiEndpoint(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, '');
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${cleaned}/v1/chat/completions`;
    }
  } catch {
    // Fallback if non-standard URL string
  }
  return `${cleaned}/chat/completions`;
}

export function toOpenAiMessages(
  systemSegments: ChatRequest['systemSegments'],
  messages: AgentMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  const systemText = systemSegments.map((s) => s.content).join('\n\n').trim();
  if (systemText) {
    out.push({ role: 'system', content: systemText });
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      const assistantPayload: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        assistantPayload.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {}),
          },
        }));
      }
      out.push(assistantPayload);
    } else if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content: msg.content,
      });
    }
  }

  return out;
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

/**
 * OpenAI-compatible Chat Completions SSE provider.
 * Note: `thinking` configuration is Anthropic-only; if configured here, a warning is emitted and ignored.
 */
export class OpenAiCompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly type = 'openai';
  private readonly config: ProviderConfig;
  private readonly fetchFn: ProviderFetchFn;
  private readonly onWarning: (message: string) => void;
  private warnedThinking = false;

  constructor(config: ProviderConfig, options: OpenAiProviderOptions = {}) {
    this.config = config;
    this.name = `openai:${config.model}`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onWarning = options.onWarning ?? ((msg) => console.warn(`[wuzi-agent] ${msg}`));
  }

  private warnIfThinkingConfigured(request: ChatRequest): void {
    const enabled = request.thinking?.enabled ?? this.config.thinking?.enabled ?? false;
    if (enabled && !this.warnedThinking) {
      this.warnedThinking = true;
      this.onWarning(
        `Config "thinking" is only supported on Anthropic providers; ignoring thinking settings for OpenAI-compatible provider "${this.config.model}".`,
      );
    }
  }

  async *streamChat(
    request: ChatRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderStreamEvent> {
    this.warnIfThinkingConfigured(request);

    const apiKey = this.config.api_key;
    if (!apiKey) {
      yield {
        type: 'error',
        error: new Error(
          'Missing API key for OpenAI provider. Configure provider.api_key (e.g. "${OPENAI_API_KEY}") and set the env var.',
        ),
      };
      return;
    }

    const endpoint = buildOpenAiEndpoint(this.config.base_url ?? 'https://api.openai.com/v1');
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: toOpenAiMessages(request.systemSegments, request.messages),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    const maxTokens = request.maxTokens ?? this.config.max_tokens;
    if (maxTokens !== undefined) {
      body.max_tokens = maxTokens;
    }

    const temperature = request.temperature ?? this.config.temperature;
    if (temperature !== undefined) {
      body.temperature = temperature;
    }

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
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
        error: new Error(`OpenAI API error (${response.status}): ${errText || response.statusText}`),
      };
      return;
    }

    let stopReason: string | undefined;

    try {
      for await (const sse of parseSseStream(response.body)) {
        const trimmed = sse.data.trim();
        if (!trimmed) {
          continue;
        }
        if (trimmed === '[DONE]') {
          break;
        }

        const chunk = JSON.parse(trimmed) as OpenAiChunk;

        if (chunk.usage) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: chunk.usage.prompt_tokens ?? 0,
              outputTokens: chunk.usage.completion_tokens ?? 0,
              ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
                ? { cacheReadTokens: chunk.usage.prompt_tokens_details.cached_tokens }
                : {}),
            },
          };
        }

        const choice = chunk.choices?.[0];
        if (!choice) {
          continue;
        }

        if (choice.finish_reason) {
          stopReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (!delta) {
          continue;
        }

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
          yield { type: 'thinking_delta', delta: delta.reasoning_content, index: 0 };
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          yield { type: 'text_delta', delta: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            yield {
              type: 'tool_call_delta',
              index: tc.index ?? 0,
              id: tc.id,
              name: tc.function?.name,
              argumentsDelta: tc.function?.arguments,
            };
          }
        }
      }

      yield { type: 'done', stopReason };
    } catch (err) {
      yield { type: 'error', error: err as Error };
    }
  }
}

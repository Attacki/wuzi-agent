import type { AgentMessage, LLMProvider } from '../../types.ts';

export interface SummarizeOptions {
  signal?: AbortSignal;
  maxSummaryTokens?: number;
}

export interface SummarizeResult {
  summary: string;
  usedFallback: boolean;
  error?: string;
}

function formatMessagesForSummary(messages: AgentMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const body = msg.content.length > 1500 ? `${msg.content.slice(0, 1500)}...[truncated]` : msg.content;
    if (msg.role === 'user') {
      lines.push(`USER: ${body}`);
    } else if (msg.role === 'assistant') {
      const tools = msg.toolCalls?.map((t) => t.name).join(', ');
      lines.push(`ASSISTANT${tools ? ` [tools: ${tools}]` : ''}: ${body}`);
    } else if (msg.role === 'tool') {
      lines.push(`TOOL(${msg.toolName ?? 'tool'}${msg.isError ? ' ERROR' : ''}): ${body}`);
    }
  }
  return lines.join('\n\n');
}

function buildDeterministicFallbackSummary(messages: AgentMessage[]): string {
  const userTopics = messages
    .filter((m) => m.role === 'user')
    .slice(-5)
    .map((m) => `- ${m.content.replace(/\s+/g, ' ').slice(0, 140)}`);

  const toolsUsed = Array.from(
    new Set(messages.filter((m) => m.role === 'tool' && m.toolName).map((m) => m.toolName!)),
  );

  return [
    '## Conversation Summary (Fallback)',
    '### User Requests',
    userTopics.length > 0 ? userTopics.join('\n') : '- (none captured)',
    '### Tools Invoked',
    toolsUsed.length > 0 ? `- ${toolsUsed.join(', ')}` : '- (none)',
    `### Span\n- ${messages.length} earlier messages compacted.`,
  ].join('\n');
}

/**
 * Generates a structured summary of older conversation history via the active LLM provider,
 * falling back cleanly if the model call fails.
 */
export async function summarizeHistory(
  messages: AgentMessage[],
  provider: LLMProvider,
  options: SummarizeOptions = {},
): Promise<SummarizeResult> {
  if (messages.length === 0) {
    return { summary: '', usedFallback: false };
  }

  const transcript = formatMessagesForSummary(messages);
  const systemPrompt =
    'You are a conversation compactor. Summarize the earlier coding-agent conversation concisely and accurately in Markdown with sections: ' +
    '"## Goal", "## Findings & Decisions", "## Files & Symbols", and "## Pending State". Preserve exact file paths, symbol names, errors, and constraints.';

  let collected = '';
  try {
    for await (const event of provider.streamChat(
      {
        systemSegments: [{ id: 'compactor', content: systemPrompt, cacheable: false }],
        messages: [
          {
            role: 'user',
            content: `Summarize this earlier conversation segment:\n\n${transcript}`,
          },
        ],
        tools: [],
        maxTokens: options.maxSummaryTokens ?? 1024,
        temperature: 0.2,
      },
      options.signal,
    )) {
      if (event.type === 'text_delta') {
        collected += event.delta;
      } else if (event.type === 'error') {
        throw event.error;
      }
    }

    const trimmed = collected.trim();
    if (!trimmed) {
      throw new Error('Summarizer returned empty content');
    }
    return { summary: trimmed, usedFallback: false };
  } catch (err) {
    return {
      summary: buildDeterministicFallbackSummary(messages),
      usedFallback: true,
      error: (err as Error).message || String(err),
    };
  }
}

import type {
  AgentMessage,
  AgentMode,
  ExecutedToolResult,
  LLMProvider,
  ThinkingBlock,
  TokenUsage,
  ToolCall,
} from './types.ts';
import type { CompactionOrchestrator } from './modules/context/compaction-orchestrator.ts';
import type { TokenCounter } from './modules/context/token-counter.ts';
import type { ConversationMemory } from './modules/memory/conversation-memory.ts';
import type { SessionStore } from './modules/memory/session/session-store.ts';
import type { ToolExecutor } from './modules/tools/executor.ts';
import type { ToolRegistry } from './modules/tools/registry.ts';
import { ToolCallAccumulator } from './modules/tools/tool-call-accumulator.ts';
import type { PromptBuilder } from './prompt/prompt-builder.ts';
import type { UIPattern } from './ui-pattern.ts';

export type ReasoningStopReason = 'completed' | 'max_turns' | 'aborted' | 'timeout' | 'error';

export interface ReasoningLoopRunResult {
  status: ReasoningStopReason;
  turnsExecuted: number;
  finalText: string;
  lastError?: string;
  usageTotal: TokenUsage;
}

export interface ReasoningLoopDependencies {
  provider: LLMProvider;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  promptBuilder: PromptBuilder;
  memory: ConversationMemory;
  cwd: string;
  compactor?: CompactionOrchestrator;
  tokenCounter?: TokenCounter;
  sessionStore?: SessionStore;
  sessionId?: string;
  ui?: UIPattern;
  instructionsText?: string;
  longGapReminder?: string | null;
  shellName?: string;
}

export interface ReasoningLoopRunOptions {
  mode: AgentMode;
  maxTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
}

export const DEFAULT_MAX_REACT_TURNS = 30;

/**
 * Multi-turn ReAct execution loop with:
 * - Default cap of 30 turns
 * - Loop-level timeout + external `AbortSignal` cancellation
 * - Direct UIPattern streaming output
 * - Streaming tool argument accumulation (`ToolCallAccumulator`)
 * - Guaranteed 1:1 `tool_call` -> `tool_result` backfill
 */
export class ReasoningLoop {
  private readonly deps: ReasoningLoopDependencies;

  constructor(deps: ReasoningLoopDependencies) {
    this.deps = deps;
  }

  private async persistMessage(msg: AgentMessage): Promise<void> {
    this.deps.memory.append(msg);
    if (this.deps.sessionStore && this.deps.sessionId) {
      await this.deps.sessionStore.appendMessage(this.deps.sessionId, msg);
    }
  }

  async run(options: ReasoningLoopRunOptions): Promise<ReasoningLoopRunResult> {
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_REACT_TURNS;
    const loopController = new AbortController();
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const onExternalAbort = () => {
      loopController.abort(options.signal?.reason ?? new Error('Aborted'));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        return {
          status: 'aborted',
          turnsExecuted: 0,
          finalText: '',
          usageTotal: { inputTokens: 0, outputTokens: 0 },
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        loopController.abort(new Error(`ReAct loop timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }

    const usageTotal: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };

    let turnsExecuted = 0;
    let finalText = '';

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        if (loopController.signal.aborted) {
          return {
            status: timedOut ? 'timeout' : 'aborted',
            turnsExecuted,
            finalText,
            usageTotal,
          };
        }

        // Check context budget and compact before sending prompt if needed.
        if (this.deps.compactor) {
          const previewPrompt = this.deps.promptBuilder.build({
            mode: options.mode,
            cwd: this.deps.cwd,
            messages: this.deps.memory.getMessages(),
            instructionsText: this.deps.instructionsText,
            longGapReminder: this.deps.longGapReminder,
            shellName: this.deps.shellName,
          });
          if (this.deps.compactor.needsCompaction(this.deps.memory.getMessages(), previewPrompt.systemText)) {
            this.deps.ui?.startSpinner('Compacting context...');
            const compacted = await this.deps.compactor.compact({
              messages: this.deps.memory.getMessages(),
              provider: this.deps.provider,
              systemText: previewPrompt.systemText,
              signal: loopController.signal,
            });
            this.deps.ui?.stopSpinner();

            if (compacted.status === 'compacted' || compacted.status === 'offloaded_only') {
              this.deps.memory.replaceMessages(compacted.messages);
              if (this.deps.sessionStore && this.deps.sessionId) {
                await this.deps.sessionStore.rewriteMessages(this.deps.sessionId, compacted.messages);
              }
              this.deps.ui?.showInfo(
                `Context compacted (${compacted.tokensBefore} -> ${compacted.tokensAfter} est. tokens).`,
              );
            }
          }
        }

        const builtPrompt = this.deps.promptBuilder.build({
          mode: options.mode,
          cwd: this.deps.cwd,
          messages: this.deps.memory.getMessages(),
          instructionsText: this.deps.instructionsText,
          longGapReminder: this.deps.longGapReminder,
          shellName: this.deps.shellName,
        });

        const estimatedInput = this.deps.tokenCounter
          ? this.deps.tokenCounter.estimateMessages(builtPrompt.messages, builtPrompt.systemText)
          : 0;

        this.deps.ui?.startSpinner('Thinking...');

        const accumulator = new ToolCallAccumulator();
        const thinkingMap = new Map<number, ThinkingBlock>();
        let assistantText = '';
        let streamError: Error | undefined;

        try {
          for await (const event of this.deps.provider.streamChat(
            {
              systemSegments: builtPrompt.systemSegments,
              messages: builtPrompt.messages,
              tools: this.deps.toolRegistry.listForModel(),
              thinking: options.thinking,
            },
            loopController.signal,
          )) {
            if (event.type === 'thinking_delta') {
              const existing = thinkingMap.get(event.index) ?? { thinking: '' };
              existing.thinking += event.delta;
              thinkingMap.set(event.index, existing);
              this.deps.ui?.appendThinkingDelta(event.delta);
            } else if (event.type === 'thinking_signature') {
              const existing = thinkingMap.get(event.index) ?? { thinking: '' };
              existing.signature = (existing.signature ?? '') + event.signature;
              thinkingMap.set(event.index, existing);
            } else if (event.type === 'text_delta') {
              assistantText += event.delta;
              this.deps.ui?.appendTextDelta(event.delta);
            } else if (event.type === 'tool_call_delta') {
              accumulator.feed({
                index: event.index,
                id: event.id,
                name: event.name,
                argumentsDelta: event.argumentsDelta,
              });
            } else if (event.type === 'usage') {
              usageTotal.inputTokens += event.usage.inputTokens;
              usageTotal.outputTokens += event.usage.outputTokens;
              usageTotal.cacheCreationTokens =
                (usageTotal.cacheCreationTokens ?? 0) + (event.usage.cacheCreationTokens ?? 0);
              usageTotal.cacheReadTokens =
                (usageTotal.cacheReadTokens ?? 0) + (event.usage.cacheReadTokens ?? 0);

              if (this.deps.tokenCounter && estimatedInput > 0) {
                this.deps.tokenCounter.calibrate(estimatedInput, event.usage);
              }
            } else if (event.type === 'error') {
              streamError = event.error;
              break;
            }
          }
        } catch (err) {
          streamError = err as Error;
        } finally {
          this.deps.ui?.stopSpinner();
          this.deps.ui?.endText();
        }

        if (loopController.signal.aborted) {
          if (assistantText.trim()) {
            await this.persistMessage({
              role: 'assistant',
              content: assistantText,
            });
            finalText = assistantText;
          }
          return {
            status: timedOut ? 'timeout' : 'aborted',
            turnsExecuted,
            finalText,
            usageTotal,
          };
        }

        if (streamError) {
          this.deps.ui?.showError(streamError.message);
          return {
            status: 'error',
            turnsExecuted,
            finalText,
            lastError: streamError.message,
            usageTotal,
          };
        }

        turnsExecuted++;
        const toolCalls: ToolCall[] = accumulator.finalize();
        const thinkingBlocks = Array.from(thinkingMap.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, block]) => block)
          .filter((b) => b.thinking.length > 0);

        const assistantMessage: AgentMessage = {
          role: 'assistant',
          content: assistantText,
          ...(thinkingBlocks.length > 0 ? { thinking: thinkingBlocks } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        };

        await this.persistMessage(assistantMessage);
        finalText = assistantText;

        if (toolCalls.length === 0) {
          return {
            status: 'completed',
            turnsExecuted,
            finalText,
            usageTotal,
          };
        }

        for (const tc of toolCalls) {
          this.deps.ui?.showToolCall(tc);
        }

        // Execute batch and guarantee every `tool_call` receives a corresponding `tool_result`.
        const executedResults: ExecutedToolResult[] = await this.deps.toolExecutor.executeBatch(
          toolCalls,
          {
            mode: options.mode,
            signal: loopController.signal,
          },
        );

        for (const res of executedResults) {
          this.deps.ui?.showToolResult(res);
          await this.persistMessage({
            role: 'tool',
            toolCallId: res.toolCallId,
            toolName: res.toolName,
            content: res.result.output,
            isError: !res.result.success,
          });
        }
      }

      this.deps.ui?.showWarning(`Reached maximum ReAct turn limit (${maxTurns}).`);
      return {
        status: 'max_turns',
        turnsExecuted,
        finalText,
        usageTotal,
      };
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

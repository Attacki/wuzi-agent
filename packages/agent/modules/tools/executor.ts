import type { ReadTracker, ToolExecutionContext } from '@wuzi-agent/tools';
import { errResult } from '@wuzi-agent/tools';
import type { AgentMode, ExecutedToolResult, RegisteredTool, ToolCall } from '../../types.ts';
import type { SecurityGateway } from '../security/gateway.ts';
import type { ToolRegistry } from './registry.ts';

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  security: SecurityGateway;
  cwd: string;
  readTracker?: ReadTracker;
  defaultTimeoutMs?: number;
  sandboxRoots?: string[];
  onBeforeExecute?: (call: ToolCall, tool: RegisteredTool | undefined) => void;
  onAfterExecute?: (result: ExecutedToolResult) => void;
}

export interface ExecuteBatchOptions {
  mode: AgentMode;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface PreparedCall {
  index: number;
  call: ToolCall;
  tool?: RegisteredTool;
  immediateError?: ExecutedToolResult;
}

function linkAbortSignal(parent?: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  if (!parent) {
    return { controller, cleanup: () => {} };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  return {
    controller,
    cleanup: () => parent.removeEventListener('abort', onAbort),
  };
}

/**
 * Executes a batch of tool calls with:
 * - Read-only mode interception (`ask`/`plan` block write tools)
 * - Security gateway evaluation (5 layers)
 * - Contiguous read concurrency + serial write execution
 * - Per-tool timeouts and normalized exception handling
 * - Guaranteed 1:1 result backfill for every `ToolCall`
 */
export class ToolExecutor {
  private readonly registry: ToolRegistry;
  private readonly security: SecurityGateway;
  private readonly cwd: string;
  private readonly readTracker?: ReadTracker;
  private readonly defaultTimeoutMs: number;
  private readonly sandboxRoots?: string[];
  private readonly onBeforeExecute?: (call: ToolCall, tool: RegisteredTool | undefined) => void;
  private readonly onAfterExecute?: (result: ExecutedToolResult) => void;

  constructor(options: ToolExecutorOptions) {
    this.registry = options.registry;
    this.security = options.security;
    this.cwd = options.cwd;
    this.readTracker = options.readTracker;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.sandboxRoots = options.sandboxRoots;
    this.onBeforeExecute = options.onBeforeExecute;
    this.onAfterExecute = options.onAfterExecute;
  }

  private async runSingleWithTimeout(
    call: ToolCall,
    tool: RegisteredTool,
    options: ExecuteBatchOptions,
  ): Promise<ExecutedToolResult> {
    const start = Date.now();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const { controller, cleanup } = linkAbortSignal(options.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const context: ToolExecutionContext = {
      cwd: this.cwd,
      sandboxRoots: this.sandboxRoots,
      signal: controller.signal,
      timeoutMs,
      readTracker: this.readTracker,
    };

    try {
      this.onBeforeExecute?.(call, tool);

      if (controller.signal.aborted) {
        const res: ExecutedToolResult = {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(`Tool "${call.name}" aborted before execution.`),
          durationMs: Date.now() - start,
        };
        this.onAfterExecute?.(res);
        return res;
      }

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
          reject(new Error(`Tool "${call.name}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      const output = await Promise.race([tool.execute(call.arguments, context), timeoutPromise]);
      const res: ExecutedToolResult = {
        toolCallId: call.id,
        toolName: call.name,
        result: output,
        durationMs: Date.now() - start,
      };
      this.onAfterExecute?.(res);
      return res;
    } catch (err) {
      const res: ExecutedToolResult = {
        toolCallId: call.id,
        toolName: call.name,
        result: errResult(`Tool "${call.name}" failed: ${(err as Error).message || String(err)}`),
        durationMs: Date.now() - start,
      };
      this.onAfterExecute?.(res);
      return res;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      cleanup();
    }
  }

  private async prepareCall(
    index: number,
    call: ToolCall,
    options: ExecuteBatchOptions,
  ): Promise<PreparedCall> {
    if (options.signal?.aborted) {
      return {
        index,
        call,
        immediateError: {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(`Tool "${call.name}" skipped due to abort signal.`),
          durationMs: 0,
        },
      };
    }

    if (call.parseError) {
      return {
        index,
        call,
        immediateError: {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(call.parseError),
          durationMs: 0,
        },
      };
    }

    const tool = this.registry.get(call.name);
    if (!tool) {
      return {
        index,
        call,
        immediateError: {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(`Unknown tool "${call.name}".`),
          durationMs: 0,
        },
      };
    }

    // Read-only mode enforcement: block write tools in `ask` and `plan` modes.
    if ((options.mode === 'ask' || options.mode === 'plan') && tool.access === 'write') {
      return {
        index,
        call,
        tool,
        immediateError: {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(
            `Blocked: tool "${call.name}" requires write access, which is disabled in "${options.mode}" (read-only) mode.`,
          ),
          blockedByMode: true,
          durationMs: 0,
        },
      };
    }

    // Five-layer Security Gateway evaluation (sequential so HITL prompts never interleave).
    const secResult = await this.security.evaluate(tool, call.name, call.arguments);
    if (!secResult.allowed) {
      return {
        index,
        call,
        tool,
        immediateError: {
          toolCallId: call.id,
          toolName: call.name,
          result: errResult(secResult.reason),
          blockedBySecurity: true,
          durationMs: 0,
        },
      };
    }

    return { index, call, tool };
  }

  async executeBatch(
    toolCalls: ToolCall[],
    options: ExecuteBatchOptions,
  ): Promise<ExecutedToolResult[]> {
    if (toolCalls.length === 0) {
      return [];
    }

    const results = new Array<ExecutedToolResult>(toolCalls.length);
    let cursor = 0;

    while (cursor < toolCalls.length) {
      const currentCall = toolCalls[cursor]!;
      const currentTool = this.registry.get(currentCall.name);
      const isReadGroupCandidate =
        !currentCall.parseError && currentTool !== undefined && currentTool.access === 'read';

      if (isReadGroupCandidate) {
        // Group contiguous read tools to run concurrently after sequential security checks.
        const groupIndices: number[] = [];
        while (cursor < toolCalls.length) {
          const nextCall = toolCalls[cursor]!;
          const nextTool = this.registry.get(nextCall.name);
          if (!nextCall.parseError && nextTool !== undefined && nextTool.access === 'read') {
            groupIndices.push(cursor);
            cursor++;
          } else {
            break;
          }
        }

        const preparedReads: PreparedCall[] = [];
        for (const idx of groupIndices) {
          preparedReads.push(await this.prepareCall(idx, toolCalls[idx]!, options));
        }

        const readyToRun: PreparedCall[] = [];
        for (const item of preparedReads) {
          if (item.immediateError) {
            this.onAfterExecute?.(item.immediateError);
            results[item.index] = item.immediateError;
          } else {
            readyToRun.push(item);
          }
        }

        const executed = await Promise.all(
          readyToRun.map((item) => this.runSingleWithTimeout(item.call, item.tool!, options)),
        );
        for (let i = 0; i < readyToRun.length; i++) {
          results[readyToRun[i]!.index] = executed[i]!;
        }
      } else {
        // Write, unknown, or malformed calls execute serially in exact call order.
        const prepared = await this.prepareCall(cursor, currentCall, options);
        if (prepared.immediateError) {
          this.onAfterExecute?.(prepared.immediateError);
          results[cursor] = prepared.immediateError;
        } else {
          results[cursor] = await this.runSingleWithTimeout(prepared.call, prepared.tool!, options);
        }
        cursor++;
      }
    }

    return results;
  }
}

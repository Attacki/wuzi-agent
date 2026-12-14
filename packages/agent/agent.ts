import type {
  AgentMode,
  LLMProvider,
} from './types.ts';
import type { CompactionOrchestrator } from './modules/context/compaction-orchestrator.ts';
import type { TokenCounter } from './modules/context/token-counter.ts';
import type { ConversationMemory } from './modules/memory/conversation-memory.ts';
import type { SessionStore } from './modules/memory/session/session-store.ts';
import type { SecurityGateway } from './modules/security/gateway.ts';
import type { ToolExecutor } from './modules/tools/executor.ts';
import type { ToolRegistry } from './modules/tools/registry.ts';
import type { PromptBuilder } from './prompt/prompt-builder.ts';
import {
  DEFAULT_MAX_REACT_TURNS,
  ReasoningLoop,
  type ReasoningLoopRunResult,
} from './reasoning-loop.ts';
import type { UIPattern } from './ui-pattern.ts';

export interface AgentOptions {
  cwd: string;
  provider: LLMProvider;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  securityGateway: SecurityGateway;
  promptBuilder: PromptBuilder;
  memory: ConversationMemory;
  tokenCounter: TokenCounter;
  compactor: CompactionOrchestrator;
  ui: UIPattern;
  sessionStore?: SessionStore;
  sessionId?: string;
  instructionsText?: string;
  longGapReminder?: string | null;
  shellName?: string;
  maxTurns?: number;
  turnTimeoutMs?: number;
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
}

/**
 * Core Agent orchestrating a single user turn across Memory, PromptBuilder,
 * Provider, ToolExecutor, SecurityGateway, Compaction, and UIPattern.
 */
export class Agent {
  readonly cwd: string;
  readonly provider: LLMProvider;
  readonly toolRegistry: ToolRegistry;
  readonly toolExecutor: ToolExecutor;
  readonly securityGateway: SecurityGateway;
  readonly promptBuilder: PromptBuilder;
  readonly memory: ConversationMemory;
  readonly tokenCounter: TokenCounter;
  readonly compactor: CompactionOrchestrator;
  readonly ui: UIPattern;
  readonly sessionStore?: SessionStore;

  private sessionId?: string;
  private instructionsText?: string;
  private longGapReminder?: string | null;
  private readonly shellName?: string;
  private readonly maxTurns: number;
  private readonly turnTimeoutMs?: number;
  private readonly thinking?: { enabled: boolean; budgetTokens?: number };

  constructor(options: AgentOptions) {
    this.cwd = options.cwd;
    this.provider = options.provider;
    this.toolRegistry = options.toolRegistry;
    this.toolExecutor = options.toolExecutor;
    this.securityGateway = options.securityGateway;
    this.promptBuilder = options.promptBuilder;
    this.memory = options.memory;
    this.tokenCounter = options.tokenCounter;
    this.compactor = options.compactor;
    this.ui = options.ui;
    this.sessionStore = options.sessionStore;
    this.sessionId = options.sessionId;
    this.instructionsText = options.instructionsText;
    this.longGapReminder = options.longGapReminder;
    this.shellName = options.shellName;
    this.maxTurns = options.maxTurns ?? DEFAULT_MAX_REACT_TURNS;
    this.turnTimeoutMs = options.turnTimeoutMs;
    this.thinking = options.thinking;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  setLongGapReminder(reminder: string | null): void {
    this.longGapReminder = reminder;
  }

  setInstructionsText(text: string): void {
    this.instructionsText = text;
  }

  async run(
    userInput: string,
    options: {
      mode: AgentMode;
      signal?: AbortSignal;
      maxTurns?: number;
      timeoutMs?: number;
    },
  ): Promise<ReasoningLoopRunResult> {
    const userMsg = {
      role: 'user' as const,
      content: userInput,
      timestamp: Date.now(),
    };
    this.memory.append(userMsg);
    if (this.sessionStore && this.sessionId) {
      await this.sessionStore.appendMessage(this.sessionId, userMsg, {
        mode: options.mode,
      });
    }

    const loop = new ReasoningLoop({
      provider: this.provider,
      toolRegistry: this.toolRegistry,
      toolExecutor: this.toolExecutor,
      promptBuilder: this.promptBuilder,
      memory: this.memory,
      cwd: this.cwd,
      compactor: this.compactor,
      tokenCounter: this.tokenCounter,
      sessionStore: this.sessionStore,
      sessionId: this.sessionId,
      ui: this.ui,
      instructionsText: this.instructionsText,
      longGapReminder: this.longGapReminder,
      shellName: this.shellName,
    });

    const result = await loop.run({
      mode: options.mode,
      maxTurns: options.maxTurns ?? this.maxTurns,
      timeoutMs: options.timeoutMs ?? this.turnTimeoutMs,
      signal: options.signal,
      thinking: this.thinking,
    });

    // Clear one-time long-gap reminder after the first completed turn in the resumed session.
    this.longGapReminder = null;
    return result;
  }
}

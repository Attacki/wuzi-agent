import type { ReadTracker } from '@wuzi-agent/tools';
import type { Agent } from './agent.ts';
import type { McpConnectionPool } from './modules/mcp/pool.ts';
import type { SessionMeta, SessionRestoreResult, SessionStore } from './modules/memory/session/session-store.ts';
import type { AgentMode } from './types.ts';

export interface SlashCommandResult {
  handled: boolean;
  shouldExit?: boolean;
  output?: string;
}

export interface AgentSessionOptions {
  agent: Agent;
  sessionStore: SessionStore;
  initialMode?: AgentMode;
  mcpPool?: McpConnectionPool;
  readTracker?: ReadTracker;
  maxSessionAgeDays?: number;
  maxContextTokens?: number;
}

const SLASH_HELP_TEXT = [
  'Available commands:',
  '  /agent    Switch to agent mode (read + write tools enabled)',
  '  /ask      Switch to ask mode (read-only Q&A, write tools blocked)',
  '  /plan     Switch to plan mode (read-only planning, write tools blocked)',
  '  /compact  Compact conversation history now and report token savings',
  '  /clear    Clear conversation history and start a fresh session',
  '  /help     Show this command reference',
  '  /exit     Exit wuzi-agent cleanly',
].join('\n');

/**
 * Manages interactive session lifecycle, mode transitions, slash commands,
 * startup 30-day session cleanup, and crash-safe session recovery.
 */
export class AgentSession {
  readonly agent: Agent;
  readonly sessionStore: SessionStore;
  private readonly mcpPool?: McpConnectionPool;
  private readonly readTracker?: ReadTracker;
  private readonly maxSessionAgeDays: number;
  private readonly maxContextTokens?: number;

  private mode: AgentMode;
  private currentMeta!: SessionMeta;

  constructor(options: AgentSessionOptions) {
    this.agent = options.agent;
    this.sessionStore = options.sessionStore;
    this.mcpPool = options.mcpPool;
    this.readTracker = options.readTracker;
    this.maxSessionAgeDays = options.maxSessionAgeDays ?? 30;
    this.maxContextTokens = options.maxContextTokens;
    this.mode = options.initialMode ?? 'agent';
  }

  getMode(): AgentMode {
    return this.mode;
  }

  setMode(mode: AgentMode): void {
    this.mode = mode;
  }

  getCurrentMeta(): SessionMeta {
    return this.currentMeta;
  }

  async init(resumeSessionId?: string): Promise<{
    cleanedSessions: string[];
    restored?: SessionRestoreResult;
  }> {
    const cleanedSessions = await this.sessionStore.cleanupExpiredSessions(this.maxSessionAgeDays);

    if (resumeSessionId) {
      const prompt = this.agent.promptBuilder.build({
        mode: this.mode,
        cwd: this.agent.cwd,
        messages: [],
      });

      const restored = await this.sessionStore.loadSession(resumeSessionId, {
        compactor: this.agent.compactor,
        provider: this.agent.provider,
        systemText: prompt.systemText,
        maxContextTokens: this.maxContextTokens,
      });

      this.currentMeta = restored.meta;
      this.mode = restored.meta.mode;
      this.agent.setSessionId(restored.meta.id);
      this.agent.memory.replaceMessages(restored.messages);
      this.agent.setLongGapReminder(restored.longGapReminder);

      if (restored.droppedCorruptedTailLine) {
        this.agent.ui.showWarning('Recovered from incomplete trailing JSONL line in session log.');
      }
      if (restored.truncatedUnpairedToolCalls > 0) {
        this.agent.ui.showWarning(
          `Truncated ${restored.truncatedUnpairedToolCalls} unpaired tool message(s) on restore.`,
        );
      }
      if (restored.longGapReminder) {
        this.agent.ui.showInfo(restored.longGapReminder);
      }

      return { cleanedSessions, restored };
    }

    this.currentMeta = await this.sessionStore.createSession({
      cwd: this.agent.cwd,
      mode: this.mode,
      model: this.agent.provider.name,
    });
    this.agent.setSessionId(this.currentMeta.id);
    return { cleanedSessions };
  }

  async handleSlashCommand(rawLine: string): Promise<SlashCommandResult> {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('/')) {
      return { handled: false };
    }

    const command = trimmed.split(/\s+/)[0]!.toLowerCase();

    switch (command) {
      case '/exit':
      case '/quit':
        await this.close();
        return { handled: true, shouldExit: true, output: 'Goodbye.' };

      case '/help':
        this.agent.ui.showInfo(SLASH_HELP_TEXT);
        return { handled: true, output: SLASH_HELP_TEXT };

      case '/agent':
        this.mode = 'agent';
        this.agent.ui.showInfo('Switched mode to AGENT (read + write enabled).');
        return { handled: true, output: 'Mode: agent' };

      case '/ask':
        this.mode = 'ask';
        this.agent.ui.showInfo('Switched mode to ASK (read-only Q&A).');
        return { handled: true, output: 'Mode: ask' };

      case '/plan':
        this.mode = 'plan';
        this.agent.ui.showInfo('Switched mode to PLAN (read-only planning).');
        return { handled: true, output: 'Mode: plan' };

      case '/clear': {
        this.agent.memory.clear();
        this.agent.compactor.resetCircuitBreaker();
        this.readTracker?.clear();
        this.agent.securityGateway.rules.clearSessionRules();
        this.currentMeta = await this.sessionStore.createSession({
          cwd: this.agent.cwd,
          mode: this.mode,
          model: this.agent.provider.name,
        });
        this.agent.setSessionId(this.currentMeta.id);
        this.agent.ui.showInfo(`Cleared history and started new session "${this.currentMeta.id}".`);
        return { handled: true, output: `New session: ${this.currentMeta.id}` };
      }

      case '/compact': {
        const prompt = this.agent.promptBuilder.build({
          mode: this.mode,
          cwd: this.agent.cwd,
          messages: this.agent.memory.getMessages(),
        });
        const outcome = await this.agent.compactor.compact({
          messages: this.agent.memory.getMessages(),
          provider: this.agent.provider,
          systemText: prompt.systemText,
          force: true,
        });

        if (outcome.status === 'compacted' || outcome.status === 'offloaded_only') {
          this.agent.memory.replaceMessages(outcome.messages);
          await this.sessionStore.rewriteMessages(this.currentMeta.id, outcome.messages);
          const msg = `Compacted context: ${outcome.tokensBefore} -> ${outcome.tokensAfter} est. tokens.`;
          this.agent.ui.showInfo(msg);
          return { handled: true, output: msg };
        }

        const msg = outcome.reason ?? `Compaction skipped (${outcome.status}).`;
        this.agent.ui.showWarning(msg);
        return { handled: true, output: msg };
      }

      default: {
        const msg = `Unknown command "${command}". Type /help to see supported commands.`;
        this.agent.ui.showWarning(msg);
        return { handled: true, output: msg };
      }
    }
  }

  async handleInput(input: string, signal?: AbortSignal): Promise<SlashCommandResult & { runResult?: Awaited<ReturnType<Agent['run']>> }> {
    const trimmed = input.trim();
    if (!trimmed) {
      return { handled: true };
    }

    if (trimmed.startsWith('/')) {
      return this.handleSlashCommand(trimmed);
    }

    const runResult = await this.agent.run(trimmed, {
      mode: this.mode,
      signal,
    });
    return { handled: true, runResult };
  }

  async close(): Promise<void> {
    this.agent.ui.stopSpinner();
    if (this.mcpPool) {
      await this.mcpPool.closeAll();
    }
  }
}

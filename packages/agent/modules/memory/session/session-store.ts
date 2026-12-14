import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentMessage, AgentMode, LLMProvider } from '../../../types.ts';
import type { CompactionOrchestrator } from '../../context/compaction-orchestrator.ts';
import { TokenCounter } from '../../context/token-counter.ts';

export interface SessionMeta {
  id: string;
  title?: string;
  cwd: string;
  mode: AgentMode;
  model?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  tokenEstimate: number;
}

export interface SessionRestoreResult {
  meta: SessionMeta;
  messages: AgentMessage[];
  droppedCorruptedTailLine: boolean;
  truncatedUnpairedToolCalls: number;
  compactedOnRestore: boolean;
  longGapReminder: string | null;
}

export interface LoadSessionOptions {
  now?: number;
  longGapMs?: number;
  maxContextTokens?: number;
  compactor?: CompactionOrchestrator;
  provider?: LLMProvider;
  systemText?: string;
  tokenCounter?: TokenCounter;
  onTokenOverflow?: (messages: AgentMessage[], estimatedTokens: number) => Promise<AgentMessage[]>;
}

const DEFAULT_LONG_GAP_MS = 2 * 60 * 60 * 1000; // 2 hours
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Truncates unpaired `tool_use` (assistant messages with `toolCalls` missing matching `tool`
 * responses) and strips any orphaned `tool` messages so restored histories remain valid
 * for both Anthropic and OpenAI protocols.
 */
export function repairUnpairedToolCalls(messages: AgentMessage[]): {
  messages: AgentMessage[];
  truncatedCount: number;
} {
  const repaired: AgentMessage[] = [];
  let truncatedCount = 0;
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;

    if (msg.role === 'tool') {
      // Orphan tool message without a preceding assistant toolCalls turn.
      truncatedCount++;
      i++;
      continue;
    }

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const matchedToolMsgs: AgentMessage[] = [];
      let j = i + 1;

      while (j < messages.length && messages[j]!.role === 'tool') {
        const toolMsg = messages[j]!;
        if (toolMsg.toolCallId && expectedIds.has(toolMsg.toolCallId)) {
          matchedToolMsgs.push(toolMsg);
        }
        j++;
      }

      const coveredIds = new Set(matchedToolMsgs.map((m) => m.toolCallId));
      const allPaired = Array.from(expectedIds).every((id) => coveredIds.has(id));

      if (allPaired) {
        repaired.push(msg, ...matchedToolMsgs);
        i = j;
      } else {
        // Incomplete tool_use batch: truncate this assistant call and its partial tool messages.
        truncatedCount += 1 + (j - (i + 1));
        i = j;
      }
      continue;
    }

    repaired.push(msg);
    i++;
  }

  return { messages: repaired, truncatedCount };
}

function formatDurationHuman(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes} minute(s)`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    return `${totalHours} hour(s)`;
  }
  const days = Math.floor(totalHours / 24);
  return `${days} day(s)`;
}

/**
 * JSONL append-only session store with atomic `meta.json` persistence,
 * crash-safe restore, unpaired tool_use truncation, token-limit compaction,
 * long-gap reminders, and 30-day startup cleanup.
 */
export class SessionStore {
  readonly sessionsDir: string;
  private readonly tokenCounter: TokenCounter;

  constructor(options: { sessionsDir?: string; homeDir?: string; tokenCounter?: TokenCounter } = {}) {
    const homeDir = options.homeDir ?? os.homedir();
    this.sessionsDir = options.sessionsDir ?? path.join(homeDir, '.wuzi', 'sessions');
    this.tokenCounter = options.tokenCounter ?? new TokenCounter();
  }

  getSessionDir(sessionId: string): string {
    return path.join(this.sessionsDir, sessionId);
  }

  getMessagesPath(sessionId: string): string {
    return path.join(this.getSessionDir(sessionId), 'messages.jsonl');
  }

  getMetaPath(sessionId: string): string {
    return path.join(this.getSessionDir(sessionId), 'meta.json');
  }

  async createSession(params: {
    id?: string;
    cwd: string;
    mode: AgentMode;
    model?: string;
    title?: string;
    now?: number;
  }): Promise<SessionMeta> {
    const now = params.now ?? Date.now();
    const id =
      params.id ??
      `session_${new Date(now).toISOString().replace(/[:.]/g, '-')}_${Math.random().toString(36).slice(2, 7)}`;

    const meta: SessionMeta = {
      id,
      ...(params.title ? { title: params.title } : {}),
      cwd: params.cwd,
      mode: params.mode,
      ...(params.model ? { model: params.model } : {}),
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      tokenEstimate: 0,
    };

    await fs.mkdir(this.getSessionDir(id), { recursive: true });
    await fs.writeFile(this.getMessagesPath(id), '', 'utf-8');
    await this.writeMetaAtomic(meta);
    return meta;
  }

  /**
   * Atomically writes `meta.json` via temp file + rename so crashes never leave half-written metadata.
   */
  async writeMetaAtomic(meta: SessionMeta): Promise<void> {
    const metaPath = this.getMetaPath(meta.id);
    await fs.mkdir(path.dirname(metaPath), { recursive: true });
    const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    await fs.writeFile(tmpPath, JSON.stringify(meta, null, 2), 'utf-8');
    await fs.rename(tmpPath, metaPath);
  }

  async readMeta(sessionId: string): Promise<SessionMeta | null> {
    try {
      const raw = await fs.readFile(this.getMetaPath(sessionId), 'utf-8');
      return JSON.parse(raw) as SessionMeta;
    } catch {
      return null;
    }
  }

  /**
   * Appends a single message as one JSONL line.
   */
  async appendMessage(sessionId: string, message: AgentMessage, metaUpdate?: Partial<SessionMeta>): Promise<void> {
    const messagesPath = this.getMessagesPath(sessionId);
    await fs.mkdir(path.dirname(messagesPath), { recursive: true });
    const line = `${JSON.stringify(message)}\n`;
    await fs.appendFile(messagesPath, line, 'utf-8');

    const currentMeta = await this.readMeta(sessionId);
    if (currentMeta) {
      const nextMeta: SessionMeta = {
        ...currentMeta,
        ...metaUpdate,
        updatedAt: Date.now(),
        messageCount: currentMeta.messageCount + 1,
        tokenEstimate: currentMeta.tokenEstimate + this.tokenCounter.estimateMessage(message),
      };
      await this.writeMetaAtomic(nextMeta);
    }
  }

  /**
   * Atomically rewrites `messages.jsonl` (used after compaction or session restore repair).
   */
  async rewriteMessages(sessionId: string, messages: AgentMessage[], metaUpdate?: Partial<SessionMeta>): Promise<void> {
    const messagesPath = this.getMessagesPath(sessionId);
    await fs.mkdir(path.dirname(messagesPath), { recursive: true });
    const content = messages.map((m) => JSON.stringify(m)).join('\n') + (messages.length > 0 ? '\n' : '');
    const tmpPath = `${messagesPath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, content, 'utf-8');
    await fs.rename(tmpPath, messagesPath);

    const currentMeta = await this.readMeta(sessionId);
    if (currentMeta) {
      const nextMeta: SessionMeta = {
        ...currentMeta,
        ...metaUpdate,
        updatedAt: Date.now(),
        messageCount: messages.length,
        tokenEstimate: this.tokenCounter.estimateMessages(messages),
      };
      await this.writeMetaAtomic(nextMeta);
    }
  }

  async loadSession(sessionId: string, options: LoadSessionOptions = {}): Promise<SessionRestoreResult> {
    const now = options.now ?? Date.now();
    const longGapMs = options.longGapMs ?? DEFAULT_LONG_GAP_MS;

    const rawMeta = await this.readMeta(sessionId);
    const meta: SessionMeta = rawMeta ?? {
      id: sessionId,
      cwd: process.cwd(),
      mode: 'agent',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      tokenEstimate: 0,
    };

    let rawJsonl = '';
    try {
      rawJsonl = await fs.readFile(this.getMessagesPath(sessionId), 'utf-8');
    } catch {
      rawJsonl = '';
    }

    const lines = rawJsonl
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const parsedMessages: AgentMessage[] = [];
    let droppedCorruptedTailLine = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      try {
        parsedMessages.push(JSON.parse(line) as AgentMessage);
      } catch (err) {
        if (i === lines.length - 1) {
          // Crash recovery: discard only the incomplete trailing JSONL line.
          droppedCorruptedTailLine = true;
        } else {
          throw new Error(`Corrupted JSONL at line ${i + 1} in session "${sessionId}": ${(err as Error).message}`);
        }
      }
    }

    const repaired = repairUnpairedToolCalls(parsedMessages);
    let finalMessages = repaired.messages;
    let compactedOnRestore = false;

    const counter = options.tokenCounter ?? options.compactor?.tokenCounter ?? this.tokenCounter;
    const estimatedTokens = counter.estimateMessages(finalMessages, options.systemText ?? '');
    const maxTokens = options.maxContextTokens ?? (options.compactor ? options.compactor.getThresholdTokens() : undefined);

    if (maxTokens !== undefined && estimatedTokens > maxTokens) {
      if (options.onTokenOverflow) {
        finalMessages = await options.onTokenOverflow(finalMessages, estimatedTokens);
        compactedOnRestore = true;
      } else if (options.compactor && options.provider) {
        const compacted = await options.compactor.compact({
          messages: finalMessages,
          provider: options.provider,
          systemText: options.systemText,
          force: true,
        });
        if (compacted.status === 'compacted' || compacted.status === 'offloaded_only') {
          finalMessages = compacted.messages;
          compactedOnRestore = true;
        }
      }
    }

    if (droppedCorruptedTailLine || repaired.truncatedCount > 0 || compactedOnRestore) {
      await this.rewriteMessages(sessionId, finalMessages);
    }

    const elapsed = now - meta.updatedAt;
    const longGapReminder =
      elapsed >= longGapMs
        ? `Session "${sessionId}" was resumed after ${formatDurationHuman(elapsed)} (last active ${new Date(meta.updatedAt).toISOString()}). Workspace files may have changed externally; re-verify file state before editing.`
        : null;

    return {
      meta: {
        ...meta,
        messageCount: finalMessages.length,
        tokenEstimate: counter.estimateMessages(finalMessages),
      },
      messages: finalMessages,
      droppedCorruptedTailLine,
      truncatedUnpairedToolCalls: repaired.truncatedCount,
      compactedOnRestore,
      longGapReminder,
    };
  }

  async listSessions(): Promise<SessionMeta[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.sessionsDir);
    } catch {
      return [];
    }

    const metas: SessionMeta[] = [];
    for (const entry of entries) {
      const meta = await this.readMeta(entry);
      if (meta) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => b.updatedAt - a.updatedAt);
    return metas;
  }

  /**
   * Automatically removes sessions older than `maxAgeDays` (default 30 days) on startup.
   */
  async cleanupExpiredSessions(maxAgeDays = 30, now = Date.now()): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.sessionsDir);
    } catch {
      return [];
    }

    const cutoff = now - maxAgeDays * MS_PER_DAY;
    const removed: string[] = [];

    for (const entry of entries) {
      const sessionDir = this.getSessionDir(entry);
      try {
        const stat = await fs.stat(sessionDir);
        if (!stat.isDirectory()) {
          continue;
        }
        const meta = await this.readMeta(entry);
        const lastUpdated = meta?.updatedAt ?? stat.mtimeMs;
        if (lastUpdated < cutoff) {
          await fs.rm(sessionDir, { recursive: true, force: true });
          removed.push(entry);
        }
      } catch {
        // Ignore individual directory cleanup errors so startup stays resilient.
      }
    }

    return removed;
  }
}

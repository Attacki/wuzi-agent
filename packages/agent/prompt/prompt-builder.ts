import type { AgentMessage, AgentMode, SystemSegment } from '../types.ts';
import { buildEnvironmentSegment } from './env-info.ts';
import { buildModeReminder } from './mode-reminder.ts';
import { STABLE_CODING_SEGMENTS } from './segments.ts';

export interface PromptBuildInput {
  mode: AgentMode;
  cwd: string;
  messages: AgentMessage[];
  instructionsText?: string;
  longGapReminder?: string | null;
  shellName?: string;
  now?: Date;
}

export interface BuiltPrompt {
  systemSegments: SystemSegment[];
  messages: AgentMessage[];
  systemText: string;
}

/**
 * Orchestrates prompt layout in cache-friendly order:
 * 1. Stable coding segments 01..07 (`cacheable: true`)
 * 2. Environment info + AGENTS.md instructions (`cacheable: false`)
 * 3. Conversation history
 * 4. Mode reminder (+ optional session gap reminder) at the tail
 */
export class PromptBuilder {
  build(input: PromptBuildInput): BuiltPrompt {
    const envSegment = buildEnvironmentSegment({
      cwd: input.cwd,
      shellName: input.shellName,
      now: input.now,
      instructionsText: input.instructionsText,
    });

    const reminderText = buildModeReminder(input.mode, input.longGapReminder);
    const systemSegments: SystemSegment[] = [...STABLE_CODING_SEGMENTS, envSegment];

    // Shallow-copy messages so stored history is never mutated by ephemeral tail reminders.
    const outMessages: AgentMessage[] = input.messages.map((m) => ({ ...m }));
    const lastIdx = outMessages.length - 1;

    if (lastIdx >= 0 && outMessages[lastIdx]!.role === 'user') {
      const last = outMessages[lastIdx]!;
      outMessages[lastIdx] = {
        ...last,
        content: last.content ? `${last.content}\n\n${reminderText}` : reminderText,
      };
    } else {
      // Mid-ReAct loop (after tool results) or empty history: append as uncached tail system segment
      // so OpenAI/Anthropic role sequencing (assistant -> tool -> ...) stays strictly valid.
      systemSegments.push({
        id: 'mode_reminder',
        cacheable: false,
        content: reminderText,
      });
    }

    const systemText = systemSegments.map((s) => s.content).join('\n\n');

    return {
      systemSegments,
      messages: outMessages,
      systemText,
    };
  }
}

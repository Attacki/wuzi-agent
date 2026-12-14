import type { AgentMode } from '../types.ts';

/**
 * Generates the trailing mode reminder placed after conversation history.
 */
export function buildModeReminder(mode: AgentMode, longGapReminder?: string | null): string {
  const modeGuidance: Record<AgentMode, string> = {
    agent:
      'Active Mode: AGENT (read/write enabled). Verify assumptions by reading code and run checks after edits.',
    ask:
      'Active Mode: ASK (read-only Q&A). Do NOT attempt to modify files or execute mutating commands; answer using read tools only.',
    plan:
      'Active Mode: PLAN (read-only planning). Inspect the codebase with read tools and present a concrete, actionable implementation plan without making edits.',
  };

  const parts = [`<mode-reminder>\n${modeGuidance[mode]}\n</mode-reminder>`];
  if (longGapReminder) {
    parts.push(`<session-gap-reminder>\n${longGapReminder}\n</session-gap-reminder>`);
  }
  return parts.join('\n');
}

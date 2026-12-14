import type { HitlDecision } from '../../types.ts';

export interface HitlRequest {
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  suggestedPattern?: string;
}

export type HitlPrompter = (request: HitlRequest) => Promise<HitlDecision>;

/**
 * Default non-interactive fallback prompter that cancels when no UI handler is wired.
 */
export const denyByDefaultPrompter: HitlPrompter = async () => 'cancel';

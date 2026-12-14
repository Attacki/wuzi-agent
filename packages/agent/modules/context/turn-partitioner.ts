import type { AgentMessage } from '../../types.ts';

export interface TurnPartition {
  olderMessages: AgentMessage[];
  recentMessages: AgentMessage[];
  totalTurns: number;
  olderTurnCount: number;
  recentTurnCount: number;
}

/**
 * Groups flat conversation history into logical turns (a `user` message plus all
 * following `assistant` and `tool` messages up to the next `user` message),
 * preserving tool_use/tool_result pairing and keeping the most recent `keepRecentTurns` (default 4).
 */
export function partitionByTurns(
  messages: AgentMessage[],
  keepRecentTurns = 4,
): TurnPartition {
  if (messages.length === 0) {
    return {
      olderMessages: [],
      recentMessages: [],
      totalTurns: 0,
      olderTurnCount: 0,
      recentTurnCount: 0,
    };
  }

  const turns: AgentMessage[][] = [];
  let currentTurn: AgentMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'user' && currentTurn.length > 0) {
      turns.push(currentTurn);
      currentTurn = [msg];
    } else {
      currentTurn.push(msg);
    }
  }
  if (currentTurn.length > 0) {
    turns.push(currentTurn);
  }

  const keepCount = Math.max(1, keepRecentTurns);
  if (turns.length <= keepCount) {
    return {
      olderMessages: [],
      recentMessages: turns.flat(),
      totalTurns: turns.length,
      olderTurnCount: 0,
      recentTurnCount: turns.length,
    };
  }

  const splitIdx = turns.length - keepCount;
  const olderTurns = turns.slice(0, splitIdx);
  const recentTurns = turns.slice(splitIdx);

  return {
    olderMessages: olderTurns.flat(),
    recentMessages: recentTurns.flat(),
    totalTurns: turns.length,
    olderTurnCount: olderTurns.length,
    recentTurnCount: recentTurns.length,
  };
}

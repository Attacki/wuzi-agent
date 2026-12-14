import type { ToolCall } from '../../types.ts';

interface PendingCall {
  index: number;
  id?: string;
  name?: string;
  chunks: string[];
}

export interface ToolCallDeltaInput {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

/**
 * Incrementally accumulates streamed tool_call chunks (from OpenAI or Anthropic SSE)
 * and guarantees every started tool_call resolves to a concrete `ToolCall` object
 * (capturing parse errors rather than silently dropping calls).
 */
export class ToolCallAccumulator {
  private readonly pending = new Map<number, PendingCall>();

  feed(delta: ToolCallDeltaInput): void {
    let entry = this.pending.get(delta.index);
    if (!entry) {
      entry = {
        index: delta.index,
        chunks: [],
      };
      this.pending.set(delta.index, entry);
    }

    if (delta.id) {
      entry.id = delta.id;
    }
    if (delta.name) {
      entry.name = delta.name;
    }
    if (typeof delta.argumentsDelta === 'string' && delta.argumentsDelta.length > 0) {
      entry.chunks.push(delta.argumentsDelta);
    }
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  finalize(): ToolCall[] {
    const entries = Array.from(this.pending.values()).sort((a, b) => a.index - b.index);
    const results: ToolCall[] = [];

    for (const entry of entries) {
      const id = entry.id || `call_${entry.index}_${Date.now()}`;
      const name = entry.name || 'unknown_tool';
      const rawArguments = entry.chunks.join('');

      if (rawArguments.trim() === '') {
        results.push({
          id,
          name,
          arguments: {},
          rawArguments,
        });
        continue;
      }

      try {
        const parsed: unknown = JSON.parse(rawArguments);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          results.push({
            id,
            name,
            arguments: parsed as Record<string, unknown>,
            rawArguments,
          });
        } else {
          results.push({
            id,
            name,
            arguments: {},
            rawArguments,
            parseError: `Tool arguments must be a JSON object, received ${Array.isArray(parsed) ? 'array' : typeof parsed}.`,
          });
        }
      } catch (err) {
        results.push({
          id,
          name,
          arguments: {},
          rawArguments,
          parseError: `Invalid JSON arguments for tool "${name}": ${(err as Error).message}`,
        });
      }
    }

    return results;
  }

  reset(): void {
    this.pending.clear();
  }
}

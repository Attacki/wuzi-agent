import type { AgentMessage } from '../../types.ts';

/**
 * In-memory conversation history container.
 */
export class ConversationMemory {
  private messages: AgentMessage[];

  constructor(initialMessages: AgentMessage[] = []) {
    this.messages = [...initialMessages];
  }

  append(message: AgentMessage): void {
    this.messages.push({
      ...message,
      timestamp: message.timestamp ?? Date.now(),
    });
  }

  appendMany(messages: AgentMessage[]): void {
    for (const msg of messages) {
      this.append(msg);
    }
  }

  getMessages(): AgentMessage[] {
    return [...this.messages];
  }

  replaceMessages(messages: AgentMessage[]): void {
    this.messages = [...messages];
  }

  clear(): void {
    this.messages = [];
  }

  get length(): number {
    return this.messages.length;
  }
}

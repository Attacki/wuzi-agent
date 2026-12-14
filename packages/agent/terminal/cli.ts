import readline from 'node:readline';
import type { AgentSession } from '../agent-session.ts';
import type { HitlPrompter } from '../modules/security/hitl.ts';
import type { HitlDecision } from '../types.ts';

export interface TerminalLoopOptions {
  session: AgentSession;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Interactive terminal REPL managing line reading, SIGINT cancellation of active turns,
 * slash commands, and pause-spinner HITL security prompts.
 */
export class TerminalLoop {
  private readonly session: AgentSession;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private rl: readline.Interface | null = null;
  private activeAbort: AbortController | null = null;
  private lineQueue: Array<(line: string | null) => void> = [];
  private bufferedLines: Array<string | null> = [];
  private closed = false;

  constructor(options: TerminalLoopOptions) {
    this.session = options.session;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
  }

  private ensureInterface(): readline.Interface {
    if (this.rl) {
      return this.rl;
    }

    this.rl = readline.createInterface({
      input: this.input,
      output: this.output,
      terminal: Boolean((this.input as NodeJS.ReadStream).isTTY),
    });

    this.rl.on('line', (line) => {
      const waiter = this.lineQueue.shift();
      if (waiter) {
        waiter(line);
      } else {
        this.bufferedLines.push(line);
      }
    });

    this.rl.on('close', () => {
      this.closed = true;
      while (this.lineQueue.length > 0) {
        this.lineQueue.shift()!(null);
      }
    });

    this.rl.on('SIGINT', () => {
      if (this.activeAbort && !this.activeAbort.signal.aborted) {
        this.session.agent.ui.stopSpinner();
        this.session.agent.ui.showWarning('Cancelling active turn...');
        this.activeAbort.abort(new Error('Interrupted by user (SIGINT)'));
      } else {
        this.output.write('\n');
        this.rl?.close();
      }
    });

    return this.rl;
  }

  readLine(promptText: string): Promise<string | null> {
    this.ensureInterface();
    if (this.bufferedLines.length > 0) {
      return Promise.resolve(this.bufferedLines.shift()!);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    this.output.write(promptText);
    return new Promise((resolve) => {
      this.lineQueue.push(resolve);
    });
  }

  /**
   * Builds a HITL prompter wired to this terminal interface so spinner stops cleanly
   * and user input does not conflict with the REPL reader.
   */
  createHitlPrompter(): HitlPrompter {
    return async (request) => {
      this.session.agent.ui.stopSpinner();
      this.session.agent.ui.endText();

      const argsSummary = JSON.stringify(request.args);
      this.output.write(
        `\n[Security HITL] ${request.reason}\n` +
          `  Tool: ${request.toolName}\n` +
          `  Args: ${argsSummary.length > 240 ? `${argsSummary.slice(0, 240)}...` : argsSummary}\n` +
          (request.suggestedPattern ? `  Rule pattern: ${request.suggestedPattern}\n` : ''),
      );

      while (true) {
        const answer = await this.readLine('Allow? [o]nce / [s]ession / [p]ermanent / [c]ancel: ');
        if (answer === null) {
          return 'cancel';
        }
        const norm = answer.trim().toLowerCase();
        const mapping: Record<string, HitlDecision> = {
          o: 'once',
          once: 'once',
          s: 'session',
          session: 'session',
          p: 'permanent',
          permanent: 'permanent',
          c: 'cancel',
          cancel: 'cancel',
          n: 'cancel',
          no: 'cancel',
        };
        if (mapping[norm]) {
          return mapping[norm]!;
        }
        this.output.write('Please enter o, s, p, or c.\n');
      }
    };
  }

  async run(): Promise<void> {
    this.ensureInterface();

    while (!this.closed) {
      const promptLabel = `\n[${this.session.getMode()}] > `;
      const line = await this.readLine(promptLabel);
      if (line === null) {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const controller = new AbortController();
      this.activeAbort = controller;
      try {
        const res = await this.session.handleInput(trimmed, controller.signal);
        if (res.shouldExit) {
          break;
        }
      } catch (err) {
        this.session.agent.ui.showError((err as Error).message || String(err));
      } finally {
        this.activeAbort = null;
      }
    }

    this.rl?.close();
    await this.session.close();
  }
}

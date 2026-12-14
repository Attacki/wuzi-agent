import type { AgentMode, ExecutedToolResult, PermissionTier, ToolCall } from './types.ts';

const ANSI_ESCAPE_REGEX = /\x1b\[[0-9;]*m/g;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, '');
}

/**
 * Computes terminal display column width with CJK full-width awareness.
 */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') {
    return Bun.stringWidth(plain);
  }
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300;
    width += isWide ? 2 : 1;
  }
  return width;
}

/**
 * Pads `text` with trailing spaces so its terminal column width reaches `targetWidth`.
 */
export function padDisplayEnd(text: string, targetWidth: number): string {
  const current = displayWidth(text);
  if (current >= targetWidth) {
    return text;
  }
  return text + ' '.repeat(targetWidth - current);
}

/**
 * Truncates `text` to at most `maxColumns` terminal columns without splitting CJK glyphs.
 */
export function truncateDisplayWidth(text: string, maxColumns: number): string {
  if (maxColumns <= 0) {
    return '';
  }
  if (displayWidth(text) <= maxColumns) {
    return text;
  }
  const budget = Math.max(1, maxColumns - 1);
  let out = '';
  let used = 0;
  for (const ch of stripAnsi(text)) {
    const w = displayWidth(ch);
    if (used + w > budget) {
      break;
    }
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export interface UIPatternOptions {
  write?: (chunk: string) => void;
  isTTY?: boolean;
  color?: boolean;
  columns?: number;
}

/**
 * Direct stdout terminal renderer (no event bus or intermediate presentation layer).
 * Handles streaming thinking/text deltas, tool invocations & results, blocked/error notices,
 * spinner animation, and CJK-aware alignment.
 */
export class UIPattern {
  private readonly writeFn: (chunk: string) => void;
  private readonly isTTY: boolean;
  private readonly useColor: boolean;
  private readonly fixedColumns?: number;

  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private spinnerIndex = 0;
  private spinnerLabel = '';
  private inThinkingBlock = false;
  private inTextBlock = false;

  constructor(options: UIPatternOptions = {}) {
    this.writeFn = options.write ?? ((chunk) => process.stdout.write(chunk));
    this.isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
    this.useColor = options.color ?? this.isTTY;
    this.fixedColumns = options.columns;
  }

  getColumns(): number {
    return this.fixedColumns ?? process.stdout.columns ?? 80;
  }

  private style(code: string, text: string): string {
    return this.useColor ? `${code}${text}${ANSI.reset}` : text;
  }

  private rawWrite(text: string): void {
    this.writeFn(text);
  }

  horizontalRule(label?: string): string {
    const total = Math.max(24, Math.min(this.getColumns(), 100));
    if (!label) {
      return '─'.repeat(total);
    }
    const labelStr = ` ${label} `;
    const labelW = displayWidth(labelStr);
    const left = Math.max(2, Math.floor((total - labelW) / 2));
    const right = Math.max(2, total - left - labelW);
    return `${'─'.repeat(left)}${labelStr}${'─'.repeat(right)}`;
  }

  startSpinner(label: string): void {
    this.stopSpinner();
    this.spinnerLabel = label;
    if (!this.isTTY) {
      return;
    }
    this.spinnerIndex = 0;
    const renderFrame = () => {
      const frame = SPINNER_FRAMES[this.spinnerIndex % SPINNER_FRAMES.length]!;
      this.spinnerIndex++;
      const maxLabelW = Math.max(10, this.getColumns() - 4);
      const clipped = truncateDisplayWidth(this.spinnerLabel, maxLabelW);
      this.rawWrite(`\r\x1b[K${this.style(ANSI.cyan, frame)} ${this.style(ANSI.dim, clipped)}`);
    };
    renderFrame();
    this.spinnerTimer = setInterval(renderFrame, 80);
  }

  stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.isTTY && this.spinnerLabel) {
      this.rawWrite('\r\x1b[K');
    }
    this.spinnerLabel = '';
  }

  appendThinkingDelta(delta: string): void {
    this.stopSpinner();
    if (!this.inThinkingBlock) {
      this.inThinkingBlock = true;
      this.rawWrite(`${this.style(ANSI.gray, '[thinking] ')}`);
    }
    this.rawWrite(this.style(ANSI.dim, delta));
  }

  endThinking(): void {
    if (this.inThinkingBlock) {
      this.inThinkingBlock = false;
      this.rawWrite('\n');
    }
  }

  appendTextDelta(delta: string): void {
    this.stopSpinner();
    this.endThinking();
    if (!this.inTextBlock) {
      this.inTextBlock = true;
    }
    this.rawWrite(delta);
  }

  endText(): void {
    this.endThinking();
    if (this.inTextBlock) {
      this.inTextBlock = false;
      this.rawWrite('\n');
    }
  }

  showToolCall(call: ToolCall): void {
    this.stopSpinner();
    this.endText();
    const argsStr = call.parseError ? (call.rawArguments ?? '') : JSON.stringify(call.arguments);
    const maxW = Math.max(20, this.getColumns() - displayWidth(call.name) - 8);
    const preview = truncateDisplayWidth(argsStr, maxW);
    this.rawWrite(
      `${this.style(ANSI.cyan, '⚙')} ${this.style(ANSI.bold, call.name)} ${this.style(ANSI.dim, preview)}\n`,
    );
  }

  showToolResult(res: ExecutedToolResult): void {
    this.stopSpinner();
    const icon = res.blockedByMode || res.blockedBySecurity
      ? this.style(ANSI.yellow, '⊘')
      : res.result.success
        ? this.style(ANSI.green, '✓')
        : this.style(ANSI.red, '✗');

    const firstLine = res.result.output.split(/\r?\n/)[0] ?? '';
    const maxW = Math.max(20, this.getColumns() - displayWidth(res.toolName) - 16);
    const preview = truncateDisplayWidth(firstLine, maxW);
    const duration = this.style(ANSI.gray, `(${res.durationMs}ms)`);

    this.rawWrite(`  ${icon} ${res.toolName} ${duration} ${this.style(ANSI.dim, preview)}\n`);
  }

  showBlocked(message: string): void {
    this.stopSpinner();
    this.endText();
    this.rawWrite(`${this.style(ANSI.yellow, '[blocked]')} ${message}\n`);
  }

  showWarning(message: string): void {
    this.stopSpinner();
    this.rawWrite(`${this.style(ANSI.yellow, '[warn]')} ${message}\n`);
  }

  showError(message: string): void {
    this.stopSpinner();
    this.endText();
    this.rawWrite(`${this.style(ANSI.red, '[error]')} ${message}\n`);
  }

  showInfo(message: string): void {
    this.stopSpinner();
    this.rawWrite(`${this.style(ANSI.cyan, '[info]')} ${message}\n`);
  }

  showBanner(info: {
    model: string;
    mode: AgentMode;
    tier: PermissionTier;
    sessionId: string;
    cwd: string;
    mcpToolsCount?: number;
    instructionLayers?: number;
  }): void {
    this.rawWrite(`${this.style(ANSI.cyan, this.horizontalRule('wuzi-agent'))}\n`);
    const rows: Array<[string, string]> = [
      ['Model', info.model],
      ['Mode', info.mode],
      ['Security', info.tier],
      ['Session', info.sessionId],
      ['Workspace', info.cwd],
    ];
    if (info.instructionLayers !== undefined && info.instructionLayers > 0) {
      rows.push(['AGENTS.md', `${info.instructionLayers} layer(s) loaded`]);
    }
    if (info.mcpToolsCount !== undefined && info.mcpToolsCount > 0) {
      rows.push(['MCP Tools', `${info.mcpToolsCount} tool(s)`]);
    }

    for (const [k, v] of rows) {
      this.rawWrite(`  ${padDisplayEnd(this.style(ANSI.bold, k), 12)} ${v}\n`);
    }
    this.rawWrite(`${this.style(ANSI.gray, 'Type /help for commands, /exit to quit.')}\n`);
    this.rawWrite(`${this.style(ANSI.cyan, this.horizontalRule())}\n`);
  }
}

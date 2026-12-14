import path from 'node:path';
import { normalizeForCompare } from '@wuzi-agent/tools';

export interface BlacklistMatch {
  matched: boolean;
  reason?: string;
  pattern?: string;
}

const DEFAULT_COMMAND_BLACKLIST: Array<{ regex: RegExp; reason: string }> = [
  { regex: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(\s|$|\*)/i, reason: 'Destructive root filesystem deletion' },
  { regex: /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(\s|$|\*)/i, reason: 'Destructive root filesystem deletion' },
  { regex: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+~(\/|\\|\s|$)/i, reason: 'Destructive home directory deletion' },
  { regex: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: 'Filesystem format command blocked' },
  { regex: /\bdd\s+.*\bof=\/dev\/(sd|nvme|hd|vd|disk)/i, reason: 'Raw block device write blocked' },
  { regex: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/, reason: 'Fork bomb pattern blocked' },
  { regex: /\b(shutdown|reboot|poweroff|halt)\b/i, reason: 'System power state command blocked' },
  { regex: /\bformat\s+[a-zA-Z]:/i, reason: 'Windows drive format blocked' },
  { regex: /\bdel\s+\/[fqs\s]+([a-zA-Z]:\\|C:\\Windows)/i, reason: 'Destructive Windows system deletion blocked' },
  { regex: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|pwsh|powershell)\b/i, reason: 'Piped remote code execution blocked' },
  { regex: /\bchmod\s+-R\s+777\s+\/(\s|$)/i, reason: 'Recursive root permission change blocked' },
];

const DEFAULT_SENSITIVE_PATH_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /^\/etc\/(shadow|sudoers|passwd)$/i, reason: 'Sensitive system auth file' },
  { regex: /^[a-z]:\\windows\\system32(\\|$)/i, reason: 'Windows system32 directory' },
  { regex: /(^|[\/\\])(\.ssh)[\/\\](id_[a-z0-9_]+|authorized_keys)$/i, reason: 'SSH private/auth key file' },
];

/**
 * Layer 1: Hard blacklist checking catastrophic commands and sensitive OS/credential paths.
 */
export class BlacklistChecker {
  private readonly extraCommandRegexes: RegExp[];
  private readonly extraPathPatterns: string[];

  constructor(options: { commands?: string[]; paths?: string[] } = {}) {
    this.extraCommandRegexes = (options.commands ?? []).map((pat) => new RegExp(pat, 'i'));
    this.extraPathPatterns = (options.paths ?? []).map((p) => normalizeForCompare(p));
  }

  check(
    toolName: string,
    args: Record<string, unknown>,
    candidatePaths: string[],
  ): BlacklistMatch {
    if (toolName === 'exec_command' && typeof args.command === 'string') {
      const cmd = args.command.trim();
      for (const entry of DEFAULT_COMMAND_BLACKLIST) {
        if (entry.regex.test(cmd)) {
          return { matched: true, reason: entry.reason, pattern: entry.regex.source };
        }
      }
      for (const regex of this.extraCommandRegexes) {
        if (regex.test(cmd)) {
          return { matched: true, reason: 'Matched configured command blacklist', pattern: regex.source };
        }
      }
    }

    for (const target of candidatePaths) {
      const normalized = target.replace(/\//g, path.sep);
      for (const entry of DEFAULT_SENSITIVE_PATH_PATTERNS) {
        if (entry.regex.test(target) || entry.regex.test(normalized)) {
          return { matched: true, reason: entry.reason, pattern: entry.regex.source };
        }
      }
      const normCompare = normalizeForCompare(target);
      for (const blockedPath of this.extraPathPatterns) {
        if (normCompare === blockedPath || normCompare.startsWith(blockedPath + path.sep)) {
          return { matched: true, reason: 'Matched configured path blacklist', pattern: blockedPath };
        }
      }
    }

    return { matched: false };
  }
}

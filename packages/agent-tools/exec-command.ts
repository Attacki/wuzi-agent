import fs from 'node:fs';
import path from 'node:path';
import { PathEscapeError, safeResolve } from './shared/path.ts';
import { errResult, okResult, truncateOutput } from './shared/result.ts';
import type { ToolDefinition } from './types.ts';

export interface ExecCommandArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
}

export interface ExecCommandOptions {
  /** Override Git Bash path; pass `null` to force fallback (useful in tests). */
  gitBashPath?: string | null;
  defaultTimeoutMs?: number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 300_000;

/**
 * Discovers Git Bash on Windows while avoiding WSL's `System32\bash.exe` stub.
 */
export function resolveGitBashPath(): string | null {
  if (process.platform !== 'win32') {
    return null;
  }

  const envOverride = process.env.WUZI_GIT_BASH;
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  const candidates: string[] = [];
  const gitBin = Bun.which('git');
  if (gitBin) {
    const gitRoot = path.resolve(path.dirname(gitBin), '..');
    candidates.push(
      path.join(gitRoot, 'bin', 'bash.exe'),
      path.join(gitRoot, 'usr', 'bin', 'bash.exe'),
    );
  }

  candidates.push(
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    'D:\\Git\\bin\\bash.exe',
    'D:\\Git\\usr\\bin\\bash.exe',
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const bashOnPath = Bun.which('bash');
  if (bashOnPath && !bashOnPath.toLowerCase().includes('\\windows\\system32\\bash.exe')) {
    return bashOnPath;
  }

  return null;
}

export function buildShellInvocation(
  command: string,
  gitBashOverride?: string | null,
): { argv: string[]; shellName: string } {
  if (process.platform === 'win32') {
    const gitBash = gitBashOverride === undefined ? resolveGitBashPath() : gitBashOverride;
    if (gitBash) {
      return { argv: [gitBash, '-c', command], shellName: 'git-bash' };
    }
    return { argv: ['cmd.exe', '/c', command], shellName: 'cmd' };
  }

  const bash = Bun.which('bash');
  if (bash) {
    return { argv: [bash, '-c', command], shellName: 'bash' };
  }
  return { argv: ['/bin/sh', '-c', command], shellName: 'sh' };
}

export function createExecCommandTool(options: ExecCommandOptions = {}): ToolDefinition<ExecCommandArgs> {
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  return {
    name: 'exec_command',
    description:
      'Execute a shell command inside the workspace. On Windows uses Git Bash when available, falling back to cmd /c.',
    access: 'write',
    source: 'builtin',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional working directory inside the workspace.' },
        timeout_ms: {
          type: 'integer',
          minimum: 100,
          maximum: MAX_COMMAND_TIMEOUT_MS,
          description: 'Optional timeout in milliseconds (default 30000, max 300000).',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    getTargetPaths: (args) => (typeof args?.cwd === 'string' ? [args.cwd] : []),
    async execute(args, context) {
      if (typeof args.command !== 'string' || args.command.trim() === '') {
        return errResult('Argument "command" must be a non-empty string.');
      }

      let workDir = context.cwd;
      if (args.cwd) {
        try {
          workDir = safeResolve(context.cwd, args.cwd, context.sandboxRoots);
        } catch (err) {
          if (err instanceof PathEscapeError) {
            return errResult(err.message);
          }
          throw err;
        }
      }

      const timeoutMs = Math.min(
        Math.max(100, args.timeout_ms ?? context.timeoutMs ?? defaultTimeout),
        MAX_COMMAND_TIMEOUT_MS,
      );

      if (context.signal?.aborted) {
        return errResult('Command execution aborted before start.');
      }

      const { argv, shellName } = buildShellInvocation(args.command, options.gitBashPath);
      let timedOut = false;
      let aborted = false;

      const proc = Bun.spawn(argv, {
        cwd: workDir,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
      });

      const onAbort = () => {
        aborted = true;
        try {
          proc.kill();
        } catch {
          // Process may have already exited.
        }
      };

      context.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Process may have already exited.
        }
      }, timeoutMs);

      try {
        const [stdoutText, stderrText, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);

        const parts: string[] = [];
        if (stdoutText.trimEnd()) {
          parts.push(stdoutText.trimEnd());
        }
        if (stderrText.trimEnd()) {
          parts.push(`[stderr]\n${stderrText.trimEnd()}`);
        }
        const combined = parts.join('\n') || '(no output)';
        const { text: truncatedBody } = truncateOutput(combined);

        if (aborted) {
          return errResult(`Command aborted.\n${truncatedBody}`, { exitCode, shellName });
        }
        if (timedOut) {
          return errResult(`Command timed out after ${timeoutMs}ms.\n${truncatedBody}`, {
            exitCode,
            shellName,
            timedOut: true,
          });
        }

        const summary = `Shell: ${shellName} | Exit code: ${exitCode}\n${truncatedBody}`;
        if (exitCode !== 0) {
          return {
            success: false,
            output: summary,
            error: `Command exited with code ${exitCode}`,
            metadata: { exitCode, shellName },
          };
        }

        return okResult(summary, { exitCode, shellName });
      } finally {
        clearTimeout(timer);
        context.signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

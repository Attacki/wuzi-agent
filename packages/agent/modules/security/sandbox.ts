import path from 'node:path';
import { PathEscapeError, safeResolve } from '@wuzi-agent/tools';
import type { RegisteredTool } from '../../types.ts';

export interface SandboxCheckResult {
  allowed: boolean;
  resolvedPaths: string[];
  reason?: string;
}

/**
 * Layer 2: Enforces sandbox path boundaries (defaulting to `cwd`).
 */
export class SandboxChecker {
  readonly cwd: string;
  readonly allowedRoots: string[];

  constructor(cwd: string, extraAllowedRoots: string[] = []) {
    this.cwd = path.resolve(cwd);
    this.allowedRoots = extraAllowedRoots.map((r) => path.resolve(r));
  }

  extractRawPaths(tool: RegisteredTool | undefined, args: Record<string, unknown>): string[] {
    if (tool?.getTargetPaths) {
      return tool.getTargetPaths(args, this.cwd);
    }
    const candidates: string[] = [];
    if (typeof args.path === 'string' && args.path.trim() !== '') {
      candidates.push(args.path);
    }
    if (typeof args.cwd === 'string' && args.cwd.trim() !== '') {
      candidates.push(args.cwd);
    }
    return candidates;
  }

  check(tool: RegisteredTool | undefined, args: Record<string, unknown>): SandboxCheckResult {
    const rawPaths = this.extractRawPaths(tool, args);
    const resolvedPaths: string[] = [];

    for (const rawPath of rawPaths) {
      try {
        const resolved = safeResolve(this.cwd, rawPath, this.allowedRoots);
        resolvedPaths.push(resolved);
      } catch (err) {
        if (err instanceof PathEscapeError) {
          return {
            allowed: false,
            resolvedPaths,
            reason: err.message,
          };
        }
        return {
          allowed: false,
          resolvedPaths,
          reason: `Invalid path "${rawPath}": ${(err as Error).message}`,
        };
      }
    }

    return { allowed: true, resolvedPaths };
  }
}

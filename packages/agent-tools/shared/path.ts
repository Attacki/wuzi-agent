import fs from 'node:fs';
import path from 'node:path';

/**
 * Error thrown when a path resolves outside the allowed workspace/sandbox roots.
 */
export class PathEscapeError extends Error {
  readonly targetPath: string;
  readonly resolvedPath: string;
  readonly allowedRoots: string[];

  constructor(targetPath: string, resolvedPath: string, allowedRoots: string[], reason?: string) {
    const suffix = reason ? ` (${reason})` : '';
    super(`Path "${targetPath}" resolves to "${resolvedPath}", outside allowed roots: [${allowedRoots.join(', ')}]${suffix}`);
    this.name = 'PathEscapeError';
    this.targetPath = targetPath;
    this.resolvedPath = resolvedPath;
    this.allowedRoots = allowedRoots;
  }
}

/**
 * Normalizes a filesystem path for reliable containment comparison across platforms.
 */
export function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns true if `candidate` is identical to `root` or strictly nested inside `root`.
 */
export function isPathWithin(candidate: string, root: string): boolean {
  const normCandidate = normalizeForCompare(candidate);
  const normRoot = normalizeForCompare(root);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Finds the realpath of the nearest existing ancestor directory/file so symlink escapes
 * can be detected even when creating new nested files.
 */
function resolveNearestRealpath(targetPath: string): { realBase: string; suffix: string } {
  let current = path.resolve(targetPath);
  const tailSegments: string[] = [];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    tailSegments.unshift(path.basename(current));
    current = parent;
  }

  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return {
    realBase,
    suffix: tailSegments.length > 0 ? path.join(...tailSegments) : '',
  };
}

/**
 * Safely resolves `targetPath` relative to `rootDir` while enforcing containment inside
 * `rootDir` (or `extraAllowedRoots`) at both lexical and symlink-resolved levels.
 */
export function safeResolve(
  rootDir: string,
  targetPath: string,
  extraAllowedRoots: string[] = [],
): string {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new PathEscapeError(String(targetPath ?? ''), '', [rootDir], 'empty path');
  }

  const normalizedRoot = path.resolve(rootDir);
  const allowedRoots = [normalizedRoot, ...extraAllowedRoots.map((r) => path.resolve(r))];
  const resolved = path.resolve(normalizedRoot, targetPath);

  if (!allowedRoots.some((root) => isPathWithin(resolved, root))) {
    throw new PathEscapeError(targetPath, resolved, allowedRoots);
  }

  // Also verify via realpath of nearest existing ancestor to defeat symlink escapes.
  const { realBase, suffix } = resolveNearestRealpath(resolved);
  const realCandidate = suffix ? path.join(realBase, suffix) : realBase;
  const realAllowedRoots = allowedRoots.map((root) =>
    fs.existsSync(root) ? fs.realpathSync(root) : root,
  );

  if (!realAllowedRoots.some((root) => isPathWithin(realCandidate, root))) {
    throw new PathEscapeError(targetPath, realCandidate, realAllowedRoots, 'symlink escape');
  }

  return resolved;
}

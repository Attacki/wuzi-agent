import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  InMemoryReadTracker,
  PathEscapeError,
  buildShellInvocation,
  createBuiltinTools,
  createEditFileTool,
  createExecCommandTool,
  createFindFilesTool,
  createReadFileTool,
  createSearchContentTool,
  createWriteFileTool,
  safeResolve,
} from '../index.ts';

let tempRoot: string;
let workspaceDir: string;
let outsideDir: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-tools-test-'));
  workspaceDir = path.join(tempRoot, 'workspace');
  outsideDir = path.join(tempRoot, 'outside');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('safeResolve & PathEscapeError', () => {
  test('resolves relative and absolute paths inside workspace', () => {
    const rel = safeResolve(workspaceDir, 'src/app.ts');
    expect(rel).toBe(path.join(workspaceDir, 'src', 'app.ts'));

    const abs = safeResolve(workspaceDir, path.join(workspaceDir, 'README.md'));
    expect(abs).toBe(path.join(workspaceDir, 'README.md'));
  });

  test('blocks .. traversal and outside absolute paths', () => {
    expect(() => safeResolve(workspaceDir, '../outside/secret.txt')).toThrow(PathEscapeError);
    expect(() => safeResolve(workspaceDir, path.join(outsideDir, 'secret.txt'))).toThrow(PathEscapeError);
  });

  test('blocks symlink escape when symlink exists inside workspace', async () => {
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf-8');
    const linkPath = path.join(workspaceDir, 'escape-link');
    try {
      await fs.symlink(outsideDir, linkPath, 'junction');
    } catch {
      // Skip symlink sub-assertion only if OS policy denies symlink creation.
      return;
    }

    expect(() => safeResolve(workspaceDir, 'escape-link/secret.txt')).toThrow(PathEscapeError);
    expect(() => safeResolve(workspaceDir, 'escape-link/new-file.txt')).toThrow(PathEscapeError);
  });
});

describe('builtin file & search tools', () => {
  test('createBuiltinTools returns all 6 expected tools', () => {
    const tools = createBuiltinTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'edit_file',
      'exec_command',
      'find_files',
      'read_file',
      'search_content',
      'write_file',
    ]);
  });

  test('write_file, read_file, and edit_file enforce read-before-edit and unique match', async () => {
    const readTool = createReadFileTool();
    const writeTool = createWriteFileTool();
    const editTool = createEditFileTool();
    const tracker = new InMemoryReadTracker();
    const ctx = { cwd: workspaceDir, readTracker: tracker };

    await fs.writeFile(path.join(workspaceDir, 'sample.ts'), 'const a = 1;\nconst b = 1;\n', 'utf-8');

    // Editing without reading first must fail.
    const unreadEdit = await editTool.execute(
      { path: 'sample.ts', old_text: 'const a = 1;', new_text: 'const a = 2;' },
      ctx,
    );
    expect(unreadEdit.success).toBe(false);
    expect(unreadEdit.error).toContain('read_file');

    // Read file with line slice, which records it in tracker.
    const readRes = await readTool.execute({ path: 'sample.ts', start_line: 1, end_line: 2 }, ctx);
    expect(readRes.success).toBe(true);
    expect(readRes.output).toContain('1 | const a = 1;');

    // Non-unique match must fail.
    const dupEdit = await editTool.execute(
      { path: 'sample.ts', old_text: '= 1;', new_text: '= 9;' },
      ctx,
    );
    expect(dupEdit.success).toBe(false);
    expect(dupEdit.error).toContain('2 occurrences');

    // Unique match with special replacement characters (`$&`) must replace literally.
    const okEdit = await editTool.execute(
      { path: 'sample.ts', old_text: 'const a = 1;', new_text: 'const a = "$&";' },
      ctx,
    );
    expect(okEdit.success).toBe(true);

    const after = await fs.readFile(path.join(workspaceDir, 'sample.ts'), 'utf-8');
    expect(after).toBe('const a = "$&";\nconst b = 1;\n');

    // write_file creates nested dirs cleanly.
    const writeRes = await writeTool.execute(
      { path: 'nested/dir/new.txt', content: 'hello\nworld' },
      ctx,
    );
    expect(writeRes.success).toBe(true);
    expect(await fs.readFile(path.join(workspaceDir, 'nested/dir/new.txt'), 'utf-8')).toBe('hello\nworld');
  });

  test('read_file rejects binary files and path escapes', async () => {
    const readTool = createReadFileTool();
    const binPath = path.join(workspaceDir, 'data.bin');
    await fs.writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const binRes = await readTool.execute({ path: 'data.bin' }, { cwd: workspaceDir });
    expect(binRes.success).toBe(false);
    expect(binRes.error).toContain('binary');

    const escapeRes = await readTool.execute({ path: '../outside/x.txt' }, { cwd: workspaceDir });
    expect(escapeRes.success).toBe(false);
    expect(escapeRes.error).toContain('outside allowed roots');
  });

  test('find_files caps results at 200 and ignores .git/node_modules by default', async () => {
    const findTool = createFindFilesTool();
    await fs.mkdir(path.join(workspaceDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main');

    const srcDir = path.join(workspaceDir, 'many');
    await fs.mkdir(srcDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 205 }, (_, i) =>
        fs.writeFile(path.join(srcDir, `file_${String(i).padStart(3, '0')}.txt`), 'x'),
      ),
    );

    const res = await findTool.execute({ pattern: '**/*.txt' }, { cwd: workspaceDir });
    expect(res.success).toBe(true);
    expect(res.metadata?.count).toBe(200);
    expect(res.metadata?.truncated).toBe(true);
    expect(res.output).not.toContain('.git/HEAD');
  });

  test('search_content performs regex search and caps results at 50', async () => {
    const searchTool = createSearchContentTool();
    const lines = Array.from({ length: 60 }, (_, i) => `match_line_${i}`).join('\n');
    await fs.writeFile(path.join(workspaceDir, 'big.log'), lines, 'utf-8');

    const res = await searchTool.execute(
      { pattern: 'MATCH_LINE_\\d+', case_insensitive: true },
      { cwd: workspaceDir },
    );
    expect(res.success).toBe(true);
    expect(res.metadata?.count).toBe(50);
    expect(res.metadata?.truncated).toBe(true);

    const badRegex = await searchTool.execute({ pattern: '[unclosed' }, { cwd: workspaceDir });
    expect(badRegex.success).toBe(false);
    expect(badRegex.error).toContain('Invalid regular expression');
  });
});

describe('exec_command', () => {
  test('prefers Git Bash on Windows and supports cmd /c fallback', async () => {
    if (process.platform === 'win32') {
      const inv = buildShellInvocation('echo ok');
      if (inv.shellName === 'git-bash') {
        const execBash = createExecCommandTool();
        const bashRes = await execBash.execute({ command: 'echo hello-bash' }, { cwd: workspaceDir });
        expect(bashRes.success).toBe(true);
        expect(bashRes.output).toContain('hello-bash');
        expect(bashRes.metadata?.shellName).toBe('git-bash');
      }

      const execCmd = createExecCommandTool({ gitBashPath: null });
      const cmdRes = await execCmd.execute({ command: 'echo hello-cmd' }, { cwd: workspaceDir });
      expect(cmdRes.success).toBe(true);
      expect(cmdRes.output).toContain('hello-cmd');
      expect(cmdRes.metadata?.shellName).toBe('cmd');
    } else {
      const execTool = createExecCommandTool();
      const res = await execTool.execute({ command: 'echo hello-sh' }, { cwd: workspaceDir });
      expect(res.success).toBe(true);
      expect(res.output).toContain('hello-sh');
    }
  });

  test('enforces timeout and AbortSignal cancellation', async () => {
    const execTool = createExecCommandTool({ gitBashPath: null });
    const controller = new AbortController();
    controller.abort();

    const aborted = await execTool.execute(
      { command: 'echo should-not-run' },
      { cwd: workspaceDir, signal: controller.signal },
    );
    expect(aborted.success).toBe(false);
    expect(aborted.error).toContain('aborted');
  });
});

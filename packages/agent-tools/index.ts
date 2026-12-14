import { createEditFileTool } from './edit-file.ts';
import { createExecCommandTool, type ExecCommandOptions } from './exec-command.ts';
import { createFindFilesTool } from './find-files.ts';
import { createReadFileTool } from './read-file.ts';
import { createSearchContentTool } from './search-content.ts';
import { createWriteFileTool } from './write-file.ts';
import type { ToolDefinition } from './types.ts';

export * from './types.ts';
export * from './shared/path.ts';
export * from './shared/result.ts';
export { createReadFileTool } from './read-file.ts';
export { createWriteFileTool } from './write-file.ts';
export { createEditFileTool } from './edit-file.ts';
export { createExecCommandTool, resolveGitBashPath, buildShellInvocation } from './exec-command.ts';
export { createFindFilesTool, MAX_FIND_FILES_LIMIT } from './find-files.ts';
export { createSearchContentTool, MAX_SEARCH_CONTENT_LIMIT } from './search-content.ts';

export interface BuiltinToolsOptions {
  execCommand?: ExecCommandOptions;
}

/**
 * Instantiates the 6 standard built-in tools for wuzi-agent.
 */
export function createBuiltinTools(options: BuiltinToolsOptions = {}): ToolDefinition<any>[] {
  return [
    createReadFileTool(),
    createWriteFileTool(),
    createEditFileTool(),
    createExecCommandTool(options.execCommand),
    createFindFilesTool(),
    createSearchContentTool(),
  ];
}

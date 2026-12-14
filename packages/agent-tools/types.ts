/**
 * Tool access classification used for read/write concurrency grouping and read-only mode enforcement.
 */
export type ToolAccess = 'read' | 'write';

/**
 * Shared read-tracking contract used by read_file, write_file, and edit_file
 * to enforce read-before-edit semantics within a session.
 */
export interface ReadTracker {
  markRead(resolvedPath: string): void;
  hasRead(resolvedPath: string): boolean;
  clear(): void;
}

/**
 * Runtime execution context passed to every tool invocation.
 */
export interface ToolExecutionContext {
  cwd: string;
  sandboxRoots?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  readTracker?: ReadTracker;
}

/**
 * Normalized output returned by a tool execution.
 */
export interface ToolOutput {
  success: boolean;
  output: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Model-agnostic tool definition consumed by both LLM providers and the local executor.
 */
export interface ToolDefinition<TArgs = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  access: ToolAccess;
  source?: 'builtin' | 'mcp';
  getTargetPaths?: (args: TArgs, cwd: string) => string[];
  execute: (args: TArgs, context: ToolExecutionContext) => Promise<ToolOutput>;
}

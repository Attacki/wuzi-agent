import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  Agent,
  AgentSession,
  CompactionOrchestrator,
  ConversationMemory,
  McpConnectionPool,
  OffloadManager,
  PromptBuilder,
  SecurityGateway,
  SessionStore,
  TerminalLoop,
  TokenCounter,
  ToolExecutor,
  ToolRegistry,
  UIPattern,
  adaptMcpServerTools,
  createProvider,
  loadAgentInstructions,
  loadConfig,
  runConfigOnboarding,
  type AgentMode,
} from '@wuzi-agent/core';
import { InMemoryReadTracker, createBuiltinTools, resolveGitBashPath } from '@wuzi-agent/tools';

interface CliArgs {
  cwd: string;
  mode?: AgentMode;
  resume?: string;
  prompt?: string;
  help: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    cwd: process.cwd(),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if ((arg === '--cwd' || arg === '-C') && argv[i + 1]) {
      result.cwd = path.resolve(argv[++i]!);
    } else if ((arg === '--mode' || arg === '-m') && argv[i + 1]) {
      const m = argv[++i]!.toLowerCase();
      if (m === 'agent' || m === 'ask' || m === 'plan') {
        result.mode = m;
      }
    } else if ((arg === '--resume' || arg === '-r') && argv[i + 1]) {
      result.resume = argv[++i]!;
    } else if ((arg === '--prompt' || arg === '-p') && argv[i + 1]) {
      result.prompt = argv[++i]!;
    }
  }

  return result;
}

function askOnce(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<void> {
  const cli = parseCliArgs(Bun.argv.slice(2));
  if (cli.help) {
    process.stdout.write(
      [
        'wuzi-agent — TypeScript + Bun CLI Coding Agent',
        '',
        'Usage: bun start [-- [options]]',
        '  -p, --prompt <text>    Run a single prompt non-interactively and exit',
        '  -m, --mode <mode>      Initial mode: agent | ask | plan',
        '  -r, --resume <id>      Resume an existing session ID',
        '  -C, --cwd <dir>        Set workspace root directory',
        '  -h, --help             Show help',
      ].join('\n') + '\n',
    );
    return;
  }

  const ui = new UIPattern();
  const homeDir = os.homedir();

  // Step 1: Load 3-layer config (running interactive onboarding if all layers are missing) & AGENTS.md instructions
  let loadedConfig = await loadConfig({ cwd: cli.cwd, homeDir });
  if (loadedConfig.allMissing && !cli.prompt && process.stdin.isTTY) {
    await runConfigOnboarding({ cwd: cli.cwd, homeDir, ask: askOnce });
    loadedConfig = await loadConfig({ cwd: cli.cwd, homeDir });
  }
  const config = loadedConfig.config;
  if (loadedConfig.missingEnvVars.length > 0) {
    ui.showWarning(
      `Unset environment variable(s) referenced in config: ${loadedConfig.missingEnvVars.join(', ')}`,
    );
  }
  const instructions = await loadAgentInstructions({ cwd: cli.cwd, homeDir });
  for (const warn of instructions.warnings) {
    ui.showWarning(warn);
  }

  // Step 2: Initialize LLM Provider & Token Counter
  const provider = createProvider(config.provider, {
    onWarning: (msg) => ui.showWarning(msg),
  });
  const tokenCounter = new TokenCounter();

  // Step 3: Initialize Built-in Tools, MCP Lazy Pool & Tool Registry
  const readTracker = new InMemoryReadTracker();
  const registry = new ToolRegistry();
  registry.registerMany(createBuiltinTools());

  const mcpPool = new McpConnectionPool(config.mcp_servers ?? {});
  let mcpToolsCount = 0;
  if (mcpPool.listServerNames().length > 0) {
    const { discovered, failures } = await mcpPool.discoverAllTools();
    for (const failure of failures) {
      ui.showWarning(`MCP server "${failure.serverName}" discovery failed: ${failure.error}`);
    }
    for (const entry of discovered) {
      const adapted = adaptMcpServerTools(mcpPool, entry.serverName, entry.tools, entry.config);
      registry.registerMany(adapted);
      mcpToolsCount += adapted.length;
    }
  }

  // Step 4: Initialize 5-Layer Security Gateway, ToolExecutor & Context Compaction Six-Piece Suite
  const securityGateway = new SecurityGateway({
    cwd: cli.cwd,
    homeDir,
    tier: config.security?.tier ?? 'default',
    sandboxRoots: config.security?.sandbox_roots,
    blacklistCommands: config.security?.blacklist_commands,
    blacklistPaths: config.security?.blacklist_paths,
  });
  await securityGateway.init();

  const toolExecutor = new ToolExecutor({
    registry,
    security: securityGateway,
    cwd: cli.cwd,
    readTracker,
    defaultTimeoutMs: config.tool_timeout_ms ?? 30_000,
    sandboxRoots: config.security?.sandbox_roots,
  });

  const spillDir = path.join(homeDir, '.wuzi', 'offload');
  const compactor = new CompactionOrchestrator({
    tokenCounter,
    offloadManager: new OffloadManager({
      spillDir,
      singleItemCharThreshold: config.context?.spill_char_threshold ?? 8_000,
      totalToolCharBudget: config.context?.offload_total_char_budget ?? 32_000,
    }),
    maxContextTokens: config.context?.max_tokens ?? 64_000,
    compactThresholdRatio: config.context?.compact_threshold_ratio ?? 0.8,
    keepRecentTurns: config.context?.keep_recent_turns ?? 4,
  });

  // Step 5: Initialize Session Store (auto-cleanup 30d), Agent & AgentSession
  const sessionStore = new SessionStore({ homeDir, tokenCounter });
  const memory = new ConversationMemory();
  const shellName = process.platform === 'win32' ? (resolveGitBashPath() ? 'git-bash' : 'cmd') : 'sh';

  const agent = new Agent({
    cwd: cli.cwd,
    provider,
    toolRegistry: registry,
    toolExecutor,
    securityGateway,
    promptBuilder: new PromptBuilder(),
    memory,
    tokenCounter,
    compactor,
    ui,
    sessionStore,
    instructionsText: instructions.combinedText,
    shellName,
    maxTurns: config.max_turns ?? 30,
    turnTimeoutMs: config.turn_timeout_ms,
    thinking: config.provider.thinking
      ? {
          enabled: Boolean(config.provider.thinking.enabled),
          budgetTokens: config.provider.thinking.budget_tokens,
        }
      : undefined,
  });

  const session = new AgentSession({
    agent,
    sessionStore,
    initialMode: cli.mode ?? config.mode ?? 'agent',
    mcpPool,
    readTracker,
    maxContextTokens: config.context?.max_tokens,
  });
  await session.init(cli.resume);

  // Step 6: Start Terminal UI Loop (or run single-shot `--prompt`)
  if (cli.prompt) {
    try {
      await session.handleInput(cli.prompt);
    } finally {
      await session.close();
    }
    return;
  }

  const terminal = new TerminalLoop({ session });
  securityGateway.setPrompter(terminal.createHitlPrompter());

  ui.showBanner({
    model: provider.name,
    mode: session.getMode(),
    tier: securityGateway.getTier(),
    sessionId: session.getCurrentMeta().id,
    cwd: cli.cwd,
    mcpToolsCount,
    instructionLayers: instructions.layers.length,
  });

  await terminal.run();
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${(err as Error).stack || (err as Error).message}\n`);
  process.exit(1);
});

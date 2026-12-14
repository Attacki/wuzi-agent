import path from 'node:path';
import type { HitlDecision, PermissionTier, RegisteredTool, RuleAction } from '../../types.ts';
import { BlacklistChecker } from './blacklist.ts';
import { denyByDefaultPrompter, type HitlPrompter } from './hitl.ts';
import { RuleStore, type SecurityRule } from './rules.ts';
import { SandboxChecker } from './sandbox.ts';
import { resolveTierFallback } from './tiers.ts';

export type SecurityLayer = 'blacklist' | 'sandbox' | 'rules' | 'tier' | 'hitl';

export interface SecurityEvaluation {
  allowed: boolean;
  action: RuleAction;
  layer: SecurityLayer;
  reason: string;
  matchedRule?: SecurityRule;
  hitlDecision?: HitlDecision;
}

export interface SecurityGatewayOptions {
  cwd: string;
  homeDir?: string;
  tier?: PermissionTier;
  sandboxRoots?: string[];
  blacklistCommands?: string[];
  blacklistPaths?: string[];
  prompter?: HitlPrompter;
  ruleStore?: RuleStore;
}

/**
 * Five-layer security gateway:
 * 1. Blacklist -> 2. Sandbox path -> 3. Rules (session/project/global) -> 4. Permission tier -> 5. HITL
 */
export class SecurityGateway {
  readonly blacklist: BlacklistChecker;
  readonly sandbox: SandboxChecker;
  readonly rules: RuleStore;
  private tier: PermissionTier;
  private prompter: HitlPrompter;

  constructor(options: SecurityGatewayOptions) {
    this.tier = options.tier ?? 'default';
    this.blacklist = new BlacklistChecker({
      commands: options.blacklistCommands,
      paths: options.blacklistPaths,
    });
    this.sandbox = new SandboxChecker(options.cwd, options.sandboxRoots);
    this.rules = options.ruleStore ?? new RuleStore({ cwd: options.cwd, homeDir: options.homeDir });
    this.prompter = options.prompter ?? denyByDefaultPrompter;
  }

  async init(): Promise<void> {
    await this.rules.load();
  }

  setTier(tier: PermissionTier): void {
    this.tier = tier;
  }

  getTier(): PermissionTier {
    return this.tier;
  }

  setPrompter(prompter: HitlPrompter): void {
    this.prompter = prompter;
  }

  private buildSubjectStrings(
    toolName: string,
    args: Record<string, unknown>,
    resolvedPaths: string[],
  ): string[] {
    const subjects: string[] = [];
    for (const p of resolvedPaths) {
      subjects.push(p);
      const rel = path.relative(this.sandbox.cwd, p).replace(/\\/g, '/');
      if (rel) {
        subjects.push(rel);
      }
    }
    if (toolName === 'exec_command' && typeof args.command === 'string') {
      subjects.push(args.command.trim());
    }
    if (subjects.length === 0) {
      subjects.push(toolName);
    }
    return subjects;
  }

  private buildSuggestedPattern(
    toolName: string,
    args: Record<string, unknown>,
    resolvedPaths: string[],
  ): string | undefined {
    if (toolName === 'exec_command' && typeof args.command === 'string') {
      const firstWord = args.command.trim().split(/\s+/)[0];
      return firstWord ? `${firstWord}*` : undefined;
    }
    if (resolvedPaths[0]) {
      const rel = path.relative(this.sandbox.cwd, resolvedPaths[0]).replace(/\\/g, '/');
      return rel || undefined;
    }
    return undefined;
  }

  async evaluate(
    tool: RegisteredTool | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<SecurityEvaluation> {
    // Layer 2 path resolution runs early so Layer 1 can also inspect resolved target paths,
    // while keeping strict Layer 1 -> Layer 2 -> Layer 3 -> Layer 4 -> Layer 5 decision precedence.
    const rawPaths = this.sandbox.extractRawPaths(tool, args);
    const candidateResolved = rawPaths.map((p) => path.resolve(this.sandbox.cwd, p));

    // Layer 1: Blacklist (check both raw and resolved path strings)
    const blacklistMatch = this.blacklist.check(toolName, args, [...rawPaths, ...candidateResolved]);
    if (blacklistMatch.matched) {
      return {
        allowed: false,
        action: 'deny',
        layer: 'blacklist',
        reason: `Blocked by security blacklist: ${blacklistMatch.reason ?? 'prohibited operation'}`,
      };
    }

    // Layer 2: Sandbox path
    const sandboxResult = this.sandbox.check(tool, args);
    if (!sandboxResult.allowed) {
      return {
        allowed: false,
        action: 'deny',
        layer: 'sandbox',
        reason: `Blocked by sandbox boundary: ${sandboxResult.reason ?? 'path outside sandbox'}`,
      };
    }

    // Layer 3: Rules (session > project > global)
    const subjects = this.buildSubjectStrings(toolName, args, sandboxResult.resolvedPaths);
    const matchedRule = this.rules.match(toolName, subjects);
    if (matchedRule) {
      if (matchedRule.action === 'allow') {
        return {
          allowed: true,
          action: 'allow',
          layer: 'rules',
          reason: `Allowed by ${matchedRule.scope} rule (${matchedRule.id})`,
          matchedRule,
        };
      }
      if (matchedRule.action === 'deny') {
        return {
          allowed: false,
          action: 'deny',
          layer: 'rules',
          reason: `Denied by ${matchedRule.scope} rule (${matchedRule.id})`,
          matchedRule,
        };
      }
      // Rule action === 'ask' proceeds to Layer 5 HITL.
    }

    // Layer 4: Permission tier fallback (when no rule or rule === 'ask')
    const tierAction = matchedRule ? 'ask' : resolveTierFallback(this.tier, tool?.access ?? 'write');
    if (tierAction === 'allow') {
      return {
        allowed: true,
        action: 'allow',
        layer: 'tier',
        reason: `Allowed by permission tier "${this.tier}"`,
      };
    }

    // Layer 5: HITL confirmation
    const suggestedPattern = this.buildSuggestedPattern(toolName, args, sandboxResult.resolvedPaths);
    const reason = matchedRule
      ? `Rule (${matchedRule.scope}) requires confirmation for "${toolName}"`
      : `Permission tier "${this.tier}" requires confirmation for "${toolName}"`;

    const decision = await this.prompter({
      toolName,
      args,
      reason,
      suggestedPattern,
    });

    switch (decision) {
      case 'once':
        return {
          allowed: true,
          action: 'allow',
          layer: 'hitl',
          reason: 'Allowed once by user confirmation',
          hitlDecision: 'once',
        };
      case 'session':
        this.rules.addSessionRule(toolName, 'allow', suggestedPattern);
        return {
          allowed: true,
          action: 'allow',
          layer: 'hitl',
          reason: 'Allowed for session by user confirmation',
          hitlDecision: 'session',
        };
      case 'permanent':
        await this.rules.addPermanentRule('project', toolName, 'allow', suggestedPattern);
        return {
          allowed: true,
          action: 'allow',
          layer: 'hitl',
          reason: 'Allowed permanently in project rules by user confirmation',
          hitlDecision: 'permanent',
        };
      case 'cancel':
      default:
        return {
          allowed: false,
          action: 'deny',
          layer: 'hitl',
          reason: 'Tool call cancelled by user (HITL)',
          hitlDecision: 'cancel',
        };
    }
  }
}

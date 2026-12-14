import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RuleAction } from '../../types.ts';

export type RuleScope = 'session' | 'project' | 'global';

export interface SecurityRule {
  id: string;
  tool: string;
  pattern?: string;
  action: RuleAction;
  scope: RuleScope;
  createdAt: number;
}

interface PersistedRulesFile {
  rules?: Array<Omit<SecurityRule, 'scope'>>;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const wildcarded = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${wildcarded}$`, process.platform === 'win32' ? 'i' : '');
}

function matchesPattern(rulePattern: string | undefined, candidates: string[]): boolean {
  if (!rulePattern || rulePattern === '*') {
    return true;
  }
  const regex = globToRegex(rulePattern);
  return candidates.some((c) => regex.test(c) || c.includes(rulePattern));
}

function actionPriority(action: RuleAction): number {
  switch (action) {
    case 'deny':
      return 3;
    case 'ask':
      return 2;
    case 'allow':
      return 1;
  }
}

/**
 * Layer 3: Manages global, project, and session security rules.
 */
export class RuleStore {
  readonly globalRulesPath: string;
  readonly projectRulesPath: string;
  private globalRules: SecurityRule[] = [];
  private projectRules: SecurityRule[] = [];
  private sessionRules: SecurityRule[] = [];

  constructor(options: { cwd: string; homeDir?: string }) {
    const homeDir = options.homeDir ?? os.homedir();
    this.globalRulesPath = path.join(homeDir, '.wuzi', 'rules.yaml');
    this.projectRulesPath = path.join(path.resolve(options.cwd), '.wuzi', 'rules.yaml');
  }

  async load(): Promise<void> {
    this.globalRules = await this.readRulesFile(this.globalRulesPath, 'global');
    this.projectRules = await this.readRulesFile(this.projectRulesPath, 'project');
  }

  private async readRulesFile(filePath: string, scope: RuleScope): Promise<SecurityRule[]> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const parsed = Bun.YAML.parse(content) as PersistedRulesFile | null;
      if (!parsed || !Array.isArray(parsed.rules)) {
        return [];
      }
      return parsed.rules
        .filter((r) => r && typeof r.tool === 'string' && (r.action === 'allow' || r.action === 'deny' || r.action === 'ask'))
        .map((r) => ({
          id: r.id ?? `${scope}_${Date.now()}`,
          tool: r.tool,
          ...(r.pattern ? { pattern: r.pattern } : {}),
          action: r.action,
          scope,
          createdAt: r.createdAt ?? Date.now(),
        }));
    } catch {
      return [];
    }
  }

  private async writeRulesFile(filePath: string, rules: SecurityRule[]): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const payload = {
      rules: rules.map(({ scope: _scope, ...rest }) => rest),
    };
    const yaml = Bun.YAML.stringify(payload, null, 2);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, yaml, 'utf-8');
    await fs.rename(tmpPath, filePath);
  }

  addSessionRule(tool: string, action: RuleAction, pattern?: string): SecurityRule {
    const rule: SecurityRule = {
      id: `session_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      tool,
      ...(pattern ? { pattern } : {}),
      action,
      scope: 'session',
      createdAt: Date.now(),
    };
    this.sessionRules.push(rule);
    return rule;
  }

  async addPermanentRule(
    scope: 'project' | 'global',
    tool: string,
    action: RuleAction,
    pattern?: string,
  ): Promise<SecurityRule> {
    const rule: SecurityRule = {
      id: `${scope}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      tool,
      ...(pattern ? { pattern } : {}),
      action,
      scope,
      createdAt: Date.now(),
    };
    if (scope === 'project') {
      this.projectRules.push(rule);
      await this.writeRulesFile(this.projectRulesPath, this.projectRules);
    } else {
      this.globalRules.push(rule);
      await this.writeRulesFile(this.globalRulesPath, this.globalRules);
    }
    return rule;
  }

  listRules(): SecurityRule[] {
    return [...this.sessionRules, ...this.projectRules, ...this.globalRules];
  }

  clearSessionRules(): void {
    this.sessionRules = [];
  }

  /**
   * Matches rules by scope precedence (session > project > global).
   * Within the highest matching scope, `deny` overrides `ask` overrides `allow`.
   */
  match(toolName: string, subjectStrings: string[]): SecurityRule | null {
    const scopes: SecurityRule[][] = [this.sessionRules, this.projectRules, this.globalRules];

    for (const list of scopes) {
      const matched = list.filter(
        (rule) =>
          (rule.tool === '*' || rule.tool === toolName) &&
          matchesPattern(rule.pattern, subjectStrings),
      );
      if (matched.length > 0) {
        matched.sort((a, b) => actionPriority(b.action) - actionPriority(a.action));
        return matched[0]!;
      }
    }

    return null;
  }
}

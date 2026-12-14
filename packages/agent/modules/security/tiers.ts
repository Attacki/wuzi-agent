import type { ToolAccess } from '@wuzi-agent/tools';
import type { PermissionTier, RuleAction } from '../../types.ts';

/**
 * Layer 4: Permission tier fallback when no explicit rule matched.
 */
export function resolveTierFallback(tier: PermissionTier, access: ToolAccess): RuleAction {
  switch (tier) {
    case 'strict':
      return 'ask';
    case 'default':
      return access === 'read' ? 'allow' : 'ask';
    case 'permissive':
      return 'allow';
  }
}

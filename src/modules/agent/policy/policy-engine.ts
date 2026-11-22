import type { UserSettings } from '../../settings/settings.types.js';
import {
  APPROVAL_STRICTNESS,
  type AnyTool,
  type ApprovalMode,
  type IntegrationProvider,
} from '../tools/types.js';

export type PolicyDecision =
  | { decision: 'allow'; mode: 'auto'; reasons: string[] }
  | { decision: 'confirm'; mode: 'confirm'; reasons: string[] }
  | { decision: 'approve'; mode: 'approve'; reasons: string[] }
  | {
      decision: 'deny';
      code: 'PERMISSION_DENIED' | 'INTEGRATION_NOT_CONNECTED';
      reasons: string[];
    };

export interface PolicyInput {
  tool: AnyTool;
  args: unknown;
  settings: UserSettings & { policyOverrides?: Record<string, ApprovalMode> };
  now: Date;
  /** Run has ingested untrusted external content. */
  tainted: boolean;
  /** null = every permission (single default role). */
  grantedPermissions: ReadonlySet<string> | null;
  connectedIntegrations: ReadonlySet<IntegrationProvider>;
}

const stricter = (a: ApprovalMode, b: ApprovalMode): ApprovalMode =>
  APPROVAL_STRICTNESS[a] >= APPROVAL_STRICTNESS[b] ? a : b;

/**
 * Pure, deterministic authorisation for one tool call. Evaluated in code on every
 * execution — the LLM cannot influence it except through the arguments it proposes.
 */
export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const { tool } = input;
  const reasons: string[] = [];

  if (input.grantedPermissions && !input.grantedPermissions.has(tool.permission)) {
    return {
      decision: 'deny',
      code: 'PERMISSION_DENIED',
      reasons: [`missing permission ${tool.permission}`],
    };
  }
  if (tool.requiresIntegration && !input.connectedIntegrations.has(tool.requiresIntegration)) {
    return {
      decision: 'deny',
      code: 'INTEGRATION_NOT_CONNECTED',
      reasons: [`${tool.requiresIntegration} is not connected`],
    };
  }

  let mode: ApprovalMode =
    typeof tool.approval === 'function'
      ? tool.approval(input.args as never, { settings: input.settings, now: input.now })
      : tool.approval;
  reasons.push(`default: ${mode}`);

  const override = input.settings.policyOverrides?.[tool.name];
  if (override) {
    if (APPROVAL_STRICTNESS[override] >= APPROVAL_STRICTNESS[mode]) {
      mode = override;
      reasons.push(`user setting: ${override}`);
    } else if (tool.relaxable) {
      mode = override;
      reasons.push(`user setting relaxed to ${override}`);
    } else {
      reasons.push(`user setting ${override} ignored (not relaxable)`);
    }
  }

  if (input.tainted && tool.crossesTrustBoundary) {
    const before = mode;
    mode = stricter(mode, 'approve');
    if (mode !== before) reasons.push('escalated: run read untrusted external content');
  }

  if (input.tainted && tool.confirmIfTainted) {
    const before = mode;
    mode = stricter(mode, 'confirm');
    if (mode !== before)
      reasons.push('escalated: persistent write after reading untrusted content');
  }

  if (mode === 'auto') return { decision: 'allow', mode, reasons };
  if (mode === 'confirm') return { decision: 'confirm', mode, reasons };
  return { decision: 'approve', mode, reasons };
}

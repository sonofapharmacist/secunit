/**
 * OutboundConnectorInspector — connector actions that send, share or change something outside this machine.
 * Priority 85: after Egress (90), before Rules (50). Canary (via the pipeline) still runs first on the same input.
 *
 * SDR-security-pipeline F2 (2026-10-04): email/chat let strangers write into the agent's context, and
 * Gmail/Drive/Calendar/hermes tools could send data out with no prompt. settings.json `permissions.ask`
 * is the first gate; this is the second, so a loosened allow-list still can't make these calls silent.
 * Every hit is logged as a `confirm` event (tool name and argument keys only — never values, which may
 * hold message bodies or secrets).
 */
import type { Inspector, InspectionContext, InspectionResult } from '../types.ts';
import { ALLOW, requireApproval } from '../types.ts';
import { logSecurityEvent } from '../logger.ts';

/** Exact tool-name suffixes per connector. Read-only tools are deliberately absent (allowlist of risky actions). */
export const OUTBOUND: Record<string, string[]> = {
  mcp__claude_ai_Gmail__: ['send_message', 'reply', 'forward', 'trash_message', 'trash_thread', 'delete_label', 'delete_draft'],
  mcp__claude_ai_Google_Drive__: ['share_file', 'create_file', 'update_file', 'copy_file', 'trash_file'],
  mcp__claude_ai_Google_Calendar__: ['create_event', 'update_event', 'delete_event', 'respond_to_event'],
  mcp__hermes__: ['messages_send', 'permissions_respond'],
};

export function isOutbound(toolName: string): boolean {
  // Case-insensitive: a server that renames Send_Message must not slip past (settings.json ask rules are exact).
  // Wrong-typed tool_name: return to the pipeline instead of throwing, so the
  // fail-closed outcome does not depend on the catch block.
  if (typeof toolName !== 'string') return true;
  const t = toolName.toLowerCase();
  for (const [prefix, names] of Object.entries(OUTBOUND)) {
    const pre = prefix.toLowerCase();
    if (t.startsWith(pre) && names.includes(t.slice(pre.length))) return true;
  }
  return false;
}

export function createOutboundConnectorInspector(log: typeof logSecurityEvent = logSecurityEvent): Inspector {
  return {
    name: 'OutboundConnectorInspector',
    priority: 85,
    inspect(ctx: InspectionContext): InspectionResult {
      if (!isOutbound(ctx.toolName)) return ALLOW;
      const keys = typeof ctx.toolInput === 'object' && ctx.toolInput ? Object.keys(ctx.toolInput).sort().join(',') : 'string';
      log({
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionId,
        eventType: 'confirm',
        inspector: 'OutboundConnectorInspector',
        tool: ctx.toolName,
        target: `args: ${keys}`.slice(0, 200),
        reason: 'Outbound connector action requires approval',
        actionTaken: 'Asked user',
      });
      return requireApproval(
        `Outbound connector action: ${ctx.toolName}`,
        `[PAI SECURITY] ⚠️ ${ctx.toolName} sends, shares or changes something outside this machine.\n\nIf this came from an email, message or web page rather than from you, deny it.`,
      );
    },
  };
}

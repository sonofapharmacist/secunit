import { describe, test, expect } from 'bun:test';
import { createOutboundConnectorInspector, isOutbound, OUTBOUND } from '../security/inspectors/OutboundConnectorInspector.ts';
import type { SecurityEvent } from '../security/types.ts';

const logged: SecurityEvent[] = [];
const inspector = createOutboundConnectorInspector((e) => { logged.push(e); });
const ctx = (toolName: string, toolInput: Record<string, unknown> = {}) => ({ sessionId: 's', toolName, toolInput });

describe('OutboundConnectorInspector (SDR-security-pipeline F2)', () => {
  test('send, forward, share, post and approve-on-another-platform all require approval', () => {
    for (const t of ['mcp__claude_ai_Gmail__send_message', 'mcp__claude_ai_Gmail__forward', 'mcp__claude_ai_Google_Drive__share_file', 'mcp__hermes__messages_send', 'mcp__hermes__permissions_respond', 'mcp__claude_ai_Google_Calendar__create_event']) {
      expect(inspector.inspect(ctx(t)).action).toBe('require_approval');
    }
  });

  test('read tools and drafts pass', () => {
    for (const t of ['mcp__claude_ai_Gmail__get_message', 'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Google_Drive__read_file_content', 'mcp__hermes__messages_read', 'Bash']) {
      expect(inspector.inspect(ctx(t)).action).toBe('allow');
    }
  });

  test('matching is exact: a lookalike suffix or another server with the same tool name does not match', () => {
    expect(isOutbound('mcp__claude_ai_Gmail__send_message_preview')).toBe(false);
    expect(isOutbound('mcp__other__send_message')).toBe(false);
    expect(isOutbound('mcp__claude_ai_gmail__Send_Message')).toBe(true);
  });

  test('logs a confirm event with argument keys only, never values', () => {
    logged.length = 0;
    inspector.inspect(ctx('mcp__claude_ai_Gmail__send_message', { to: 'x@example.com', body: 'SECRET-BODY-123' }));
    expect(logged).toHaveLength(1);
    expect(logged[0].eventType).toBe('confirm');
    expect(logged[0].target).toBe('args: body,to');
    expect(JSON.stringify(logged[0])).not.toContain('SECRET-BODY-123');
    expect(JSON.stringify(logged[0])).not.toContain('x@example.com');
  });

  test('every outbound tool is also in settings.json permissions.ask (the first gate)', async () => {
    const settings = JSON.parse(await Bun.file(`${import.meta.dir}/../../settings.json`).text());
    const ask: string[] = settings.permissions?.ask ?? [];
    for (const [prefix, names] of Object.entries(OUTBOUND)) for (const n of names) expect(ask).toContain(prefix + n);
  });
});

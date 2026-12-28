/**
 * EgressInspector — Monitors outbound data exfiltration patterns in Bash commands, and blocks
 * file writes that contain credentials (exception: credential-fixtures.ts).
 * Priority 90: runs after PatternInspector (100), before RulesInspector (50).
 */
import type { Inspector, InspectionContext, InspectionResult } from '../types.ts';
import { ALLOW, deny, alert } from '../types.ts';
import { credentialFixtureReason } from '../credential-fixtures';
import { loadPatterns } from './PatternInspector';

const OUTBOUND_TOOLS = /\b(curl|wget|nc|ncat|fetch|http)\b/i;

export const CREDENTIAL_PATTERNS: [RegExp, string][] = [
  [/sk_live_/i, 'Stripe live key'],
  [/sk_test_/i, 'Stripe test key'],
  [/sk-ant-/i, 'Anthropic API key'],
  [/sk-proj-/i, 'OpenAI project key'],
  [/PRIVATE KEY/i, 'Private key material'],
  [/whsec_/i, 'Webhook secret'],
];

const EGRESS_ALERTS: [RegExp, string][] = [
  [/curl.*(-X POST|--data|\s-d\s)/i, 'HTTP POST via curl'],
  [/wget.*(--post-data|--post-file)/i, 'HTTP POST via wget'],
  [/\bnc\s/i, 'Netcat usage'],
  [/\bncat\s/i, 'Ncat usage'],
  [/\bsocat\s/i, 'Socat usage'],
  [/sendmail\b/i, 'Sendmail usage'],
  [/^(printenv|env)\s*$/i, 'Environment variable dump'],
  [/^set\s*$/i, 'Shell variable dump'],
  [/python3?\s+-c\s/i, 'Python inline execution'],
  [/node\s+-e\s/i, 'Node inline execution'],
  [/ruby\s+-e\s/i, 'Ruby inline execution'],
  [/perl\s+-e\s/i, 'Perl inline execution'],
];

const PIPE_TO_SHELL = /\|\s*(sh|bash|zsh)\b/i;

function extractWriteContent(ctx: InspectionContext): string {
  if (typeof ctx.toolInput === 'string') return ctx.toolInput;
  const input = ctx.toolInput as Record<string, unknown>;
  // Write: content field; Edit: new_string field
  const direct = (input.content ?? input.new_string ?? '') as string;
  if (direct) return direct;
  // MultiEdit: edits[].new_string
  if (Array.isArray(input.edits)) {
    return (input.edits as Array<Record<string, unknown>>)
      .map(e => String(e.new_string ?? ''))
      .join('\n');
  }
  return '';
}

class EgressInspector implements Inspector {
  name = 'EgressInspector';
  priority = 90;

  constructor(private readonly fixtures: () => unknown) {}

  inspect(ctx: InspectionContext): InspectionResult {
    // Credential scan on Write/Edit/MultiEdit — writing credentials to disk is itself the threat
    if (ctx.toolName === 'Write' || ctx.toolName === 'Edit' || ctx.toolName === 'MultiEdit') {
      const content = extractWriteContent(ctx);
      if (content) {
        for (const [pattern, label] of CREDENTIAL_PATTERNS) {
          if (pattern.test(content)) {
            const filePath = typeof ctx.toolInput === 'string' ? undefined : ctx.toolInput?.file_path;
            const reason = credentialFixtureReason(filePath, this.fixtures());
            if (reason) return alert(`${label} written to a listed credential fixture (${reason})`);
            return deny(`Credential write blocked: ${label} in ${ctx.toolName} content`);
          }
        }
      }
      return ALLOW;
    }

    if (ctx.toolName !== 'Bash') return ALLOW;

    const command =
      typeof ctx.toolInput === 'string'
        ? ctx.toolInput
        : (ctx.toolInput?.command as string | undefined) ?? '';

    if (!command) return ALLOW;

    // Credential exfiltration — only when combined with outbound tools
    if (OUTBOUND_TOOLS.test(command)) {
      for (const [pattern, label] of CREDENTIAL_PATTERNS) {
        if (pattern.test(command)) {
          return deny(`Credential exfiltration blocked: ${label} sent via outbound tool`);
        }
      }
    }

    // Pipe to shell interpreter
    if (PIPE_TO_SHELL.test(command)) {
      return deny('Piping output to shell interpreter');
    }

    // Egress monitoring — alert but allow
    for (const [pattern, label] of EGRESS_ALERTS) {
      if (pattern.test(command)) {
        return alert(`Egress detected: ${label}`);
      }
    }

    return ALLOW;
  }
}

/** `fixtures` supplies the policy's `credentialFixtures`; tests pass their own. */
export function createEgressInspector(fixtures: () => unknown = () => loadPatterns()?.credentialFixtures): Inspector {
  return new EgressInspector(fixtures);
}

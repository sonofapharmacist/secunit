#!/usr/bin/env bun
/**
 * SecurityPipeline.hook.ts — PreToolUse entry point
 *
 * Runs the inspector pipeline on every Bash, Write, Edit, and MultiEdit
 * tool call. Replaces the old SecurityValidator.hook.ts with a composable
 * inspector chain: Pattern → Egress → Rules.
 *
 * TRIGGER: PreToolUse (matcher: Bash, Write, Edit, MultiEdit)
 */

import type { InspectionContext } from './security/types';
// Runtime modules load inside main(), not at import time: a throw while loading any of them (or
// anything they import, e.g. PAI/TOOLS/Inference.ts) used to crash this hook with exit 1, which
// Claude Code treats as a non-blocking error, so the tool ran unchecked (2026-12-24, HOME unset).
async function loadPipeline() {
  const [{ InspectorPipeline }, { createPatternInspector }, { createEgressInspector }, { createRulesInspector },
    { createCanaryInspector, flushCanaryAlerts, pulseCanaryNotifier }, { createOutboundConnectorInspector }, { logSecurityEvent }] =
    await Promise.all([
      import('./security/pipeline'), import('./security/inspectors/PatternInspector'), import('./security/inspectors/EgressInspector'),
      import('./security/inspectors/RulesInspector'), import('./security/inspectors/CanaryInspector'),
      import('./security/inspectors/OutboundConnectorInspector'), import('./security/logger'),
    ]);
  const pipeline = new InspectorPipeline([
    createCanaryInspector(pulseCanaryNotifier),
    createPatternInspector(),
    createEgressInspector(),
    createOutboundConnectorInspector(), // SDR-security-pipeline F2
    createRulesInspector(),
  ]);
  return { pipeline, flushCanaryAlerts, logSecurityEvent };
}

interface HookInput {
  session_id: string;
  tool_name: string;
  tool_input: Record<string, unknown> | string;
}

function emitAsk(reason: string): void {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `[PAI SECURITY] ⚠️ ${reason}`,
    },
  }));
}

async function main(): Promise<void> {
  let input: HookInput;

  let raw = '';
  try {
    // Not readFileSync('/dev/stdin'): Claude Code's hook stdin is a socket, which can't be opened by
    // path, so that read threw and this hook silently skipped every live call (found 2026-12-24).
    raw = await Bun.stdin.text();
  } catch { /* unreadable: handled with empty below */ }

  // Claude Code always sends a payload, so nothing readable means nothing was checked. Closed and
  // empty stdin look the same here. Allowing it silently is what hid the socket bug.
  if (!raw.trim()) {
    emitAsk('Security pipeline received no input — cannot verify tool call safety');
    return;
  }

  try {
    input = JSON.parse(raw);
  } catch {
    // Content present but not valid JSON — suspicious, fail closed
    emitAsk('Security pipeline received malformed input — cannot verify tool call safety');
    return;
  }

  let loaded: Awaited<ReturnType<typeof loadPipeline>>;
  try {
    loaded = await loadPipeline();
  } catch {
    emitAsk('Security pipeline failed to load — cannot verify tool call safety');
    return;
  }
  const { pipeline, flushCanaryAlerts, logSecurityEvent } = loaded;

  const ctx: InspectionContext = {
    sessionId: input.session_id,
    toolName: input.tool_name,
    toolInput: input.tool_input,
  };

  const result = await pipeline.run(ctx);

  switch (result.action) {
    case 'deny':
      console.error(`[PAI SECURITY] 🚨 BLOCKED: ${result.reason}`);
      await flushCanaryAlerts(); // bounded; lets the P0 alert leave before exit
      process.exit(2);
      break;

    case 'require_approval':
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: result.permissionDecisionReason,
        },
      }));
      break;

    case 'alert':
      console.error(`[PAI SECURITY] ⚠️ ALERT: ${result.reason}`);
      break;

    case 'allow':
      // Log ALLOW decisions for write operations — positive audit trail for file changes
      if (input.tool_name === 'Write' || input.tool_name === 'Edit' || input.tool_name === 'MultiEdit') {
        logSecurityEvent({
          timestamp: new Date().toISOString(),
          sessionId: input.session_id,
          eventType: 'allow',
          inspector: 'pipeline',
          tool: input.tool_name,
          target: typeof input.tool_input === 'string'
            ? input.tool_input.slice(0, 200)
            : ((input.tool_input as Record<string, unknown>)?.file_path as string ?? '').slice(0, 200),
          actionTaken: 'Write operation allowed by security pipeline',
        });
      }
      break;
  }
}

main().catch(() => {
  // Uncaught exception — fail closed rather than silently allowing
  emitAsk('Security pipeline encountered an unexpected error — cannot verify tool call safety');
  process.exit(0);
});

/**
 * One line at session start when the last ~/.claude sync failed or is overdue. The work laptop has no Pulse, so
 * NightlySync's alert never reaches anyone there. NightlySync.ts writes the status file on every run.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const OVERDUE_MS = 48 * 3600_000;

export function syncStatusLine(paiDir: string, now: number = Date.now()): string | null {
  const file = join(paiDir, 'MEMORY', 'STATE', 'sync-status.json');
  if (!existsSync(file)) return null;
  try {
    const s = JSON.parse(readFileSync(file, 'utf-8')) as { ok?: boolean; at?: string; reason?: string };
    if (s.ok) {
      const age = now - Date.parse(s.at ?? '');
      if (age <= OVERDUE_MS) return null;
      return `⚠️ ~/.claude was last synced ${s.at ?? 'at an unknown time'}. Offer GP a sync: bun ~/.claude/PAI/TOOLS/NightlySync.ts`;
    }
    return `⚠️ ~/.claude sync has been failing since ${s.at ?? 'an unknown time'}. Tell GP. Reason: ${String(s.reason ?? 'unknown').slice(0, 400)}`;
  } catch {
    return '⚠️ ~/.claude sync status file is unreadable, so the last sync result is unknown.';
  }
}

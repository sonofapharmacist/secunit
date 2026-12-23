#!/usr/bin/env bun
/**
 * LoadContext.hook.ts - Inject PAI dynamic context into Claude's Context (SessionStart)
 *
 * PAI v5.0 Context Architecture:
 * - Operational rules        → CLAUDE.md (loaded natively by Claude Code; single top layer)
 * - Contextual knowledge     → @imports in CLAUDE.md (native Claude Code mechanism, v5.0)
 * - Dynamic context          → this hook (relationship, learning, work)
 *
 * This hook handles dynamic context only (v5.0 — static files moved to @imports):
 * - Injects dynamic, session-specific context:
 *   - Relationship context (recent opinions + notes)
 *   - Learning readback (signals, wisdom, failure patterns)
 *   - Active work summary (last 48h sessions + tracked projects)
 *
 * TRIGGER: SessionStart
 *
 * INPUT:
 * - Environment: PAI_DIR
 * - Files: PAI/USER/OPINIONS.md, MEMORY/RELATIONSHIP/*, MEMORY/LEARNING/*,
 *          MEMORY/WORK/*, MEMORY/STATE/progress/*.json
 *
 * OUTPUT:
 * - stdout: <system-reminder> containing dynamic context (relationship + learning)
 * - stdout: Active work summary if previous sessions have pending work
 * - stderr: Status messages and errors
 * - exit(0): Normal completion
 *
 * DESIGN (v5.0):
 * Operational rules + contextual knowledge live in CLAUDE.md (@imports, native).
 * This hook injects dynamic, session-specific context only (relationship, learning, work).
 *
 * PERFORMANCE:
 * - Blocking: Yes (context is essential)
 * - Typical execution: <50ms (no SKILL.md rebuild needed)
 * - Skipped for subagents: Yes
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { getPaiDir, getSettingsPath, handoverPath } from './lib/paths';
import { recordSessionStart } from './lib/notifications';
import { loadLearningDigest, loadWisdomFrames, loadFailurePatterns, loadSignalTrends, loadSynthesisPatterns } from './lib/learning-readback';
import { findArtifactPath } from './lib/isa-utils';
import { isV8Active } from './lib/algorithm-v8';
import { pendingReviewDigest } from './lib/doc-review-digest';
import { syncStatusLine } from './lib/sync-status';
import { exitIfAutomated } from './lib/automated-session';

interface DynamicContextConfig {
  relationshipContext?: boolean;
  learningReadback?: boolean;
  activeWorkSummary?: boolean;
}

interface Settings {
  dynamicContext?: DynamicContextConfig;
  [key: string]: unknown;
}

/**
 * Check if a dynamic context section is enabled.
 * Defaults to true if not configured (backward compatible).
 */
function isDynamicEnabled(settings: Settings, key: keyof DynamicContextConfig): boolean {
  if (!settings.dynamicContext) return true;
  const val = settings.dynamicContext[key];
  return val !== false;
}

/**
 * Load settings.json and return the settings object.
 */
function loadSettings(): Settings {
  const settingsPath = getSettingsPath();
  if (existsSync(settingsPath)) {
    try {
      return JSON.parse(readFileSync(settingsPath, 'utf-8'));
    } catch (err) {
      console.error(`⚠️ Failed to parse settings.json: ${err}`);
    }
  }
  return {};
}

// v5.0: loadStartupFiles removed — static files now loaded via @imports in CLAUDE.md.template

/**
 * Load relationship context for session startup.
 * Returns a lightweight summary of key opinions and recent notes.
 */
function loadRelationshipContext(paiDir: string): string | null {
  const parts: string[] = [];

  // Load high-confidence opinions (>0.85) from OPINIONS.md
  const opinionsPath = join(paiDir, 'USER/OPINIONS.md');
  if (existsSync(opinionsPath)) {
    try {
      const content = readFileSync(opinionsPath, 'utf-8');
      const highConfidence: string[] = [];

      const opinionBlocks = content.split(/^### /gm).slice(1);
      for (const block of opinionBlocks) {
        const lines = block.split('\n');
        const statement = lines[0]?.trim();
        const confidenceMatch = block.match(/\*\*Confidence:\*\*\s*([\d.]+)/);
        const confidence = confidenceMatch ? parseFloat(confidenceMatch[1]) : 0;

        if (confidence >= 0.85 && statement) {
          highConfidence.push(`• ${statement} (${(confidence * 100).toFixed(0)}%)`);
        }
      }

      if (highConfidence.length > 0) {
        parts.push('**Key Opinions (high confidence):**');
        parts.push(highConfidence.slice(0, 6).join('\n'));
      }
    } catch (err) {
      console.error(`⚠️ Failed to load opinions: ${err}`);
    }
  }

  // Load recent relationship notes (today and yesterday)
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  const formatDate = (d: Date) => d.toISOString().split('T')[0];
  const formatMonth = (d: Date) => d.toISOString().slice(0, 7);

  const recentNotes: string[] = [];
  for (const date of [today, yesterday]) {
    const notePath = join(
      paiDir,
      'MEMORY/RELATIONSHIP',
      formatMonth(date),
      `${formatDate(date)}.md`
    );
    if (existsSync(notePath)) {
      try {
        const content = readFileSync(notePath, 'utf-8');
        const notes = content
          .split('\n')
          .filter(line => line.trim().startsWith('- '))
          .slice(0, 5);
        if (notes.length > 0) {
          recentNotes.push(`*${formatDate(date)}:*`);
          recentNotes.push(...notes);
        }
      } catch {}
    }
  }

  if (recentNotes.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push('**Recent Relationship Notes:**');
    parts.push(recentNotes.join('\n'));
  }

  if (parts.length === 0) return null;

  return `
## Relationship Context

${parts.join('\n')}

*Full details: PAI/USER/OPINIONS.md, MEMORY/RELATIONSHIP/*
`;
}

interface WorkSession {
  type: 'recent' | 'project';
  name: string;
  title: string;
  status: string;
  timestamp: string;
  stale: boolean;
  objectives?: string[];
  handoff_notes?: string;
  next_steps?: string[];
  isa?: { id: string; status: string; progress: string } | null;
}

/**
 * Scan recent WORK/ directories (last 48h) for active sessions.
 */
function getRecentWorkSessions(paiDir: string): WorkSession[] {
  const workDir = join(paiDir, 'MEMORY', 'WORK');
  if (!existsSync(workDir)) return [];

  let sessionNames: Record<string, string> = {};
  const namesPath = join(paiDir, 'MEMORY', 'STATE', 'session-names.json');
  try {
    if (existsSync(namesPath)) {
      sessionNames = JSON.parse(readFileSync(namesPath, 'utf-8'));
    }
  } catch { /* ignore parse errors */ }

  const sessions: WorkSession[] = [];
  const now = Date.now();
  const cutoff48h = 48 * 60 * 60 * 1000;
  const seenSessionIds = new Set<string>();

  try {
    const allDirs = readdirSync(workDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^\d{8}-\d{6}_/.test(d.name))
      .map(d => d.name)
      .sort()
      .reverse()
      .slice(0, 30);

    for (const dirName of allDirs) {
      const match = dirName.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_(.+)$/);
      if (!match) continue;

      const [, y, mo, d, h, mi, s, slug] = match;
      const dirTime = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}`).getTime();

      if (now - dirTime > cutoff48h) break;

      const dirPath = join(workDir, dirName);

      // Read metadata from ISA.md frontmatter (v4.1 canonical), legacy PRD.md
      // (v4.0 consolidated, pre-rename), or META.yaml (pre-v4.0 layout).
      let status = 'UNKNOWN';
      let rawTitle = slug.replace(/-/g, ' ');
      let sessionId: string | undefined;
      const isaPath = findArtifactPath(dirName);
      const metaPath = join(dirPath, 'META.yaml');

      if (isaPath) {
        // v4.0+: Read from ISA.md / PRD.md frontmatter
        try {
          const head = readFileSync(isaPath, 'utf-8').substring(0, 600);
          const statusMatch = head.match(/^status:\s*"?(\w+)"?/m);
          // Match LAST occurrence of phase: (handle duplicate lines gracefully)
          let phaseMatch = null;
          const phaseMatches = Array.from(head.matchAll(/^phase:\s*"?(\w+)"?/gm));
          if (phaseMatches.length > 0) {
            phaseMatch = phaseMatches[phaseMatches.length - 1];
          }
          const titleMatch = head.match(/^title:\s*"?(.+?)"?\s*$/m);
          const taskMatch = head.match(/^task:\s*"?(.+?)"?\s*$/m);
          const sessionIdMatch = head.match(/^session_id:\s*"?(.+?)"?\s*$/m);
          if (statusMatch) {
            status = statusMatch[1];
          } else if (phaseMatch && phaseMatch[1]) {
            // Algorithm-written ISAs use phase: instead of status:
            const phase = phaseMatch[1].toLowerCase();
            status = (phase === 'complete' || phase === 'completed') ? 'COMPLETED' : 'ACTIVE';
          }
          if (titleMatch) rawTitle = titleMatch[1];
          else if (taskMatch) rawTitle = taskMatch[1]; // Algorithm ISAs use task: not title:
          if (sessionIdMatch) sessionId = sessionIdMatch[1]?.trim();
        } catch { /* skip */ }
      } else if (existsSync(metaPath)) {
        // Legacy: Read from META.yaml
        try {
          const meta = readFileSync(metaPath, 'utf-8');
          const statusMatch = meta.match(/^status:\s*"?(\w+)"?/m);
          const titleMatch = meta.match(/^title:\s*"?(.+?)"?\s*$/m);
          const sessionIdMatch = meta.match(/^session_id:\s*"?(.+?)"?\s*$/m);
          if (statusMatch) status = statusMatch[1];
          if (titleMatch) rawTitle = titleMatch[1];
          if (sessionIdMatch) sessionId = sessionIdMatch[1]?.trim();
        } catch { /* skip */ }
      } else {
        continue; // No ISA.md / PRD.md / META.yaml — skip
      }

      try {

        if (status === 'COMPLETED') continue;
        if (rawTitle.toLowerCase().startsWith('tasknotification') || rawTitle.length < 10) continue;
        if (sessionId && seenSessionIds.has(sessionId)) continue;
        if (sessionId) seenSessionIds.add(sessionId);

        const title = (sessionId && sessionNames[sessionId]) || rawTitle;

        if (sessions.length >= 8) break;

        let isa: WorkSession['isa'] = null;
        try {
          // v4.1: ISA.md at root; v4.0: PRD.md at root; pre-v4.0: PRD-*.md.
          // findArtifactPath already covers v4.0/v4.1; fall back to date-stamped
          // PRD-*.md files only when neither ISA.md nor PRD.md is present.
          let artifactFile: string | null = isaPath;
          if (!artifactFile) {
            const files = readdirSync(dirPath).filter(f =>
              (f.startsWith('ISA-') || f.startsWith('PRD-')) && f.endsWith('.md')
            );
            if (files.length > 0) artifactFile = join(dirPath, files[0]);
          }
          if (artifactFile) {
            const isaContent = readFileSync(artifactFile, 'utf-8');
            const idMatch = isaContent.match(/^id:\s*(.+)$/m);
            const statusMatch2 = isaContent.match(/^status:\s*(.+)$/m);
            const verifyMatch = isaContent.match(/^verification_summary:\s*"?(.+?)"?$/m);
            isa = {
              id: idMatch?.[1]?.trim() || 'ISA',
              status: statusMatch2?.[1]?.trim() || 'UNKNOWN',
              progress: verifyMatch?.[1]?.trim() || '0/0'
            };
          }
        } catch { /* no artifacts */ }

        sessions.push({
          type: 'recent',
          name: dirName,
          title: title.length > 60 ? title.substring(0, 57) + '...' : title,
          status,
          timestamp: `${y}-${mo}-${d} ${h}:${mi}`,
          stale: false,
          isa
        });
      } catch { /* skip malformed */ }
    }
  } catch (err) {
    console.error(`⚠️ Error scanning WORK dirs: ${err}`);
  }

  return sessions;
}

/**
 * Load persistent project progress files, flagging stale ones (>14 days).
 */
function getProjectProgress(paiDir: string): WorkSession[] {
  const progressDir = join(paiDir, 'MEMORY', 'STATE', 'progress');
  if (!existsSync(progressDir)) return [];

  const sessions: WorkSession[] = [];
  const now = Date.now();
  const staleThreshold = 14 * 24 * 60 * 60 * 1000;

  try {
    const files = readdirSync(progressDir).filter(f => f.endsWith('-progress.json'));

    for (const file of files) {
      try {
        const content = readFileSync(join(progressDir, file), 'utf-8');

        interface ProgressFile {
          project: string;
          status: string;
          updated: string;
          objectives: string[];
          next_steps: string[];
          handoff_notes: string;
        }

        const progress = JSON.parse(content) as ProgressFile;
        if (progress.status !== 'active') continue;

        const updatedTime = new Date(progress.updated).getTime();
        const isStale = (now - updatedTime) > staleThreshold;

        sessions.push({
          type: 'project',
          name: progress.project,
          title: progress.project,
          status: 'active',
          timestamp: new Date(progress.updated).toISOString().split('T')[0],
          stale: isStale,
          objectives: progress.objectives,
          handoff_notes: progress.handoff_notes,
          next_steps: progress.next_steps
        });
      } catch { /* skip malformed */ }
    }
  } catch (err) {
    console.error(`⚠️ Error reading progress files: ${err}`);
  }

  return sessions;
}

/**
 * Unified activity dashboard — merges recent WORK sessions + persistent projects.
 */
async function checkActiveProgress(paiDir: string): Promise<string | null> {
  const recentSessions = getRecentWorkSessions(paiDir);
  const projects = getProjectProgress(paiDir);

  if (recentSessions.length === 0 && projects.length === 0) {
    return null;
  }

  let summary = '\n📋 ACTIVE WORK:\n';

  if (recentSessions.length > 0) {
    summary += '\n  ── Recent Sessions (last 48h) ──\n';
    for (const s of recentSessions) {
      summary += `\n  ⚡ ${s.title}\n`;
      summary += `     ${s.timestamp} | Status: ${s.status}\n`;
      if (s.isa) {
        summary += `     ISA: ${s.isa.id} (${s.isa.status}, ${s.isa.progress})\n`;
      }
    }
  }

  if (projects.length > 0) {
    summary += '\n  ── Tracked Projects ──\n';
    for (const proj of projects) {
      const staleTag = proj.stale ? ' ⚠️ STALE (>14d)' : '';
      summary += `\n  ${proj.stale ? '🟡' : '🔵'} ${proj.name}${staleTag}\n`;

      if (proj.objectives && proj.objectives.length > 0) {
        summary += '     Objectives:\n';
        proj.objectives.forEach(o => summary += `     • ${o}\n`);
      }

      if (proj.handoff_notes) {
        summary += `     Handoff: ${proj.handoff_notes}\n`;
      }

      if (proj.next_steps && proj.next_steps.length > 0) {
        summary += '     Next steps:\n';
        proj.next_steps.forEach(s => summary += `     → ${s}\n`);
      }
    }
  }

  // Algorithm v8: the scope gate's resume questions are injected here instead
  // of being prompted as a visible block. Gated on PAI/ALGORITHM/LATEST.
  if (isV8Active()) {
    summary += `\n🔁 Resuming any of these? Check first: is the reason for it still true, and is there a better approach now? Log the answer in its ## Decisions.\n`;
  }

  const toolsDir = paiDir + '/Tools';
  summary += `\n💡 To resume project: \`bun run ${toolsDir}/SessionProgress.ts resume <project>\`\n`;
  summary += `💡 To complete project: \`bun run ${toolsDir}/SessionProgress.ts complete <project>\`\n`;

  return summary;
}

async function main() {
  exitIfAutomated('LoadContext');
  try {
    // SessionStart hooks receive session_id via stdin JSON, not an env var —
    // Claude Code never sets CLAUDE_SESSION_ID/SESSION_ID. Read stdin first so
    // standing-instructions lookup below has a real session id to key off of.
    let stdinSessionId: string | undefined;
    let stdinSource: string | undefined;
    try {
      const stdin = await Bun.stdin.text();
      if (stdin.trim()) {
        const parsed = JSON.parse(stdin);
        stdinSessionId = parsed?.session_id;
        stdinSource = parsed?.source;
      }
    } catch {
      // No/invalid stdin — fall through, standing instructions will be skipped
    }

    // Subagents don't need dynamic context injection
    const claudeProjectDir = process.env.CLAUDE_PROJECT_DIR || '';
    const isSubagent = claudeProjectDir.includes('/.claude/Agents/') ||
                      process.env.CLAUDE_AGENT_TYPE !== undefined;

    if (isSubagent) {
      console.error('🤖 Subagent session - skipping context loading');
      process.exit(0);
    }

    const paiDir = getPaiDir();

    // Tab reset is handled by KittyEnvPersist.hook.ts (runs before this hook)

    // Record session start time for notification timing
    recordSessionStart();
    console.error('⏱️ Session start time recorded');

    // Load settings for dynamic context controls
    const settings = loadSettings();
    console.error('✅ Loaded settings.json');

    // v5.0: Static startup files now loaded via @imports in CLAUDE.md (native Claude Code mechanism)

    // Load standing-instructions from ImperativeExtractor state (if present).
    // These are imperatives the user issued earlier that must be honored
    // even after compaction has dropped them from active context.
    let standingInstructions = '';
    try {
      const sessionId = stdinSessionId || process.env.CLAUDE_SESSION_ID || process.env.SESSION_ID;
      if (sessionId) {
        const imperativesPath = join(paiDir, 'MEMORY', 'STATE', `imperatives-${sessionId}.json`);
        if (existsSync(imperativesPath)) {
          const impState = JSON.parse(readFileSync(imperativesPath, 'utf-8'));
          // schema v1 files hold single-word captures ("to", "now") — never inject them
          if (impState?.schema_version === 2 && impState.imperatives?.length > 0) {
            // This text lands inside the <system-reminder> block below. Escape angle
            // brackets and flatten newlines so a stored sentence can't close the block
            // or open a new one, including state files written before the extractor
            // stopped capturing tag-like text (review finding a4d51fd0, 2026-09-29).
            const inert = (s: unknown) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const lines = impState.imperatives.map((imp: any) => {
              const countSuffix = imp.count > 1 ? ` (×${imp.count})` : '';
              return `- [\`${inert(imp.kind)}\`] ${inert(imp.text)}${countSuffix}`;
            });
            standingInstructions = `## Standing Instructions (survived compaction)

The user typed these earlier in this session (pasted and quoted content is excluded; extraction is pattern-based). Keep honoring them unless the user has since changed course:

${lines.join('\n')}
`;
            console.error(`📌 Loaded ${impState.imperatives.length} standing instructions from imperative state`);
          }
        }
      }
    } catch (err) {
      console.error(`⚠️ Failed to load standing instructions: ${err}`);
    }

    // After compaction, inject the handover PreCompact.hook.ts persisted.
    // PreCompact's own stdout never reaches the model; this is the delivery path.
    let compactHandover = '';
    if (stdinSource === 'compact' && stdinSessionId) {
      try {
        const handoverFile = handoverPath(join(paiDir, 'MEMORY', 'STATE'), stdinSessionId);
        if (existsSync(handoverFile)) {
          compactHandover = readFileSync(handoverFile, 'utf-8').trim();
          console.error(`📦 Loaded pre-compaction handover (${compactHandover.length} chars)`);
        }
      } catch (err) {
        console.error(`⚠️ Failed to load compaction handover: ${err}`);
      }
    }

    // Load relationship context (lightweight summary)
    let relationshipContext: string | null = null;
    if (isDynamicEnabled(settings, 'relationshipContext')) {
      relationshipContext = loadRelationshipContext(paiDir);
      if (relationshipContext) {
        console.error(`💕 Loaded relationship context (${relationshipContext.length} chars)`);
      }
    } else {
      console.error('⏭️ Skipped relationship context (disabled)');
    }

    // Load learning readback context
    let learningContext = '';
    if (isDynamicEnabled(settings, 'learningReadback')) {
      const learningDigest = loadLearningDigest(paiDir);
      const wisdomFrames = loadWisdomFrames(paiDir);
      const failurePatterns = loadFailurePatterns(paiDir);
      const signalTrends = loadSignalTrends(paiDir);
      const synthesisPatterns = loadSynthesisPatterns(paiDir);
      if (synthesisPatterns) {
        console.error(`🧭 Loaded synthesis patterns (${synthesisPatterns.length} chars)`);
      }

      const learningParts: string[] = [];
      if (signalTrends) learningParts.push(signalTrends);
      if (synthesisPatterns) learningParts.push(synthesisPatterns);
      if (wisdomFrames) learningParts.push(wisdomFrames);
      if (learningDigest) learningParts.push(learningDigest);
      // Paused 2026-10-02 (GP): the implicit grader files false "failures". It reads a first-time
      // approval of the DA's own proposal as a repeated request (3/3 checked in one session were
      // false), and these were injected here as "avoid these". Re-enable only after a precision
      // sample clears the bar. Evidence: MEMORY/LEARNING/FAILURES/precision-sample-2026-10-02.md
      const FAILURE_PATTERNS_PAUSED = true;
      if (failurePatterns && !FAILURE_PATTERNS_PAUSED) learningParts.push(failurePatterns);

      learningContext = learningParts.length > 0
        ? '\n## Learning Context (auto-loaded)\n\n' + learningParts.join('\n\n')
        : '';

      if (learningParts.length > 0) {
        console.error(`📚 Loaded learning context: ${learningParts.length} sections (${learningContext.length} chars)`);
      }
    } else {
      console.error('⏭️ Skipped learning readback (disabled)');
    }

    // Inject dynamic context if we have any
    if (relationshipContext || learningContext || standingInstructions || compactHandover) {
      const message = `<system-reminder>
PAI Dynamic Context (Auto-loaded at Session Start)
${compactHandover ? '\n' + compactHandover + '\n---\n' : ''}${standingInstructions ? '\n' + standingInstructions + '---\n' : ''}${relationshipContext ?? ''}${learningContext ? '\n---\n' + learningContext : ''}
---
Dynamic context loaded. Operational rules and format templates are in CLAUDE.md.
</system-reminder>`;

      console.log(message);
      console.log('\n✅ PAI dynamic context loaded...');
    } else {
      console.log('\n✅ PAI session ready...');
    }

    // Active work summary
    if (isDynamicEnabled(settings, 'activeWorkSummary')) {
      const activeProgress = await checkActiveProgress(paiDir);
      if (activeProgress) {
        console.log(activeProgress);
        console.error(`📋 Active work summary loaded (${activeProgress.length} chars)`);
      }
    } else {
      console.error('⏭️ Skipped active work summary (disabled)');
    }

    const syncProblem = syncStatusLine(paiDir);
    if (syncProblem) console.log(`\n${syncProblem}`);

    // Pending semantic doc edits (DocIntegrity worker) — surfaced here instead of blocking Stop.
    try {
      const digest = pendingReviewDigest();
      if (digest) console.log(`\n${digest}`);
    } catch (err) {
      console.error('⚠️ doc-review digest failed:', err);
    }

    console.error('✅ PAI session initialization complete (v5.0 — static context via @imports)');
    process.exit(0);
  } catch (error) {
    console.error('❌ Error in LoadContext hook:', error);
    process.exit(0); // Non-fatal — don't block session startup
  }
}

main();

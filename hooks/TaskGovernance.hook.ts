#!/usr/bin/env bun
/**
 * TaskGovernance.hook.ts - Subagent Task Creation Governance (TaskCreated)
 *
 * PURPOSE:
 * Validates and logs task creation by subagents. Prevents runaway task spawning
 * and provides audit trail of all agent-created tasks.
 *
 * TRIGGER: TaskCreated
 *
 * INPUT:
 * - task_id: Created task identifier
 * - task_subject: Short task subject line
 * - task_description: Full task description
 * - teammate_name: Name of the agent creating the task
 * - team_name: Team context
 *
 * OUTPUT:
 * - exit(0): Allow task creation (with optional logging)
 * - exit(2): Block task creation (stderr fed back to model)
 *
 * GOVERNANCE RULES:
 * 1. Log all task creation for audit trail
 * 2. Rate limit: max 50 tasks per session to prevent runaway spawning
 * 3. Block tasks with empty descriptions (quality gate)
 */

import { appendFileSync, mkdirSync, statSync } from "fs";
import { join } from "path";
import { getPaiDir } from './lib/paths';

// A quality gate, not a security gate: input we can't read or parse lets the task
// through instead of crashing with a stack trace. Read and parse fail separately.
let raw = "";
try {
  // Not readFileSync("/dev/stdin"): Claude Code's hook stdin is a socket, which can't be opened by path.
  raw = await Bun.stdin.text();
} catch {
  process.exit(0);
}
let input: Record<string, unknown> = {};
try {
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object") input = parsed;
} catch {
  process.stderr.write("[TaskGovernance] Unparseable hook input; task allowed without checks.\n");
  process.exit(0);
}

const { task_id, task_subject, teammate_name, team_name } = input;
const task_description = typeof input.task_description === "string" ? input.task_description : "";

// --- Quality gate: block empty descriptions ---
if (task_description.trim().length < 10) {
  process.stderr.write(
    `Task creation blocked: description too short (${task_description?.length ?? 0} chars). Provide a meaningful task description of at least 10 characters.`
  );
  process.exit(2);
}

// --- Rate limit: track tasks per session via temp file ---
// CLAUDE_SESSION_ID doesn't exist in env, so we use ppid (Claude Code process); a new
// session gets a new file. One byte is appended per task and the file size is the count:
// O_APPEND writes don't race, where the old read-modify-write JSON counter lost about one
// increment in five under parallel task creation (20 parallel → 16, 2026-12-24).
const MAX_TASKS_PER_SESSION = 50;
const trackFile = join("/tmp", `pai-task-governance-${process.getuid?.() ?? "u"}-${process.ppid}.count`);
let taskCount = 0;
try {
  appendFileSync(trackFile, "x");
  taskCount = statSync(trackFile).size; // includes this task
} catch {
  // /tmp unwritable: no rate limit rather than blocking every task (quality gate, not security)
}

if (taskCount > MAX_TASKS_PER_SESSION) {
  process.stderr.write(
    `Task creation blocked: session limit of ${MAX_TASKS_PER_SESSION} tasks reached. This prevents runaway task spawning. Complete existing tasks before creating new ones.`
  );
  process.exit(2);
}

// --- Audit log ---
const logDir = join(
  getPaiDir(),
  "MEMORY/SECURITY"
);
const now = new Date();
const yearMonth = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
const logPath = join(logDir, yearMonth);

try {
  mkdirSync(logPath, { recursive: true });
  const entry = JSON.stringify({
    ts: now.toISOString(),
    event: "task_created",
    task_id,
    subject: task_subject,
    teammate: teammate_name,
    team: team_name,
    description_length: task_description?.length ?? 0,
  });
  appendFileSync(join(logPath, "task-governance.jsonl"), entry + "\n");
} catch {
  // Non-fatal: logging failure shouldn't block task creation
}

// Allow task creation
process.exit(0);

import { readFileSync, existsSync, realpathSync } from 'fs';
import { resolve, dirname, basename } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import type { Inspector, InspectionContext, InspectionResult } from '../types';
import { ALLOW, deny, requireApproval, alert } from '../types';
import { paiPath } from '../../lib/paths';
import { logSecurityEvent } from '../logger';

// ── Types ──

interface PatternEntry {
  pattern: string;
  reason: string;
}

interface PatternsConfig {
  /** Checked entry by entry in credential-fixtures.ts: anything unusable is no exception. */
  credentialFixtures?: unknown;
  version: string;
  philosophy: { mode: string; principle: string };
  bash: {
    trusted: PatternEntry[];
    blocked: PatternEntry[];
    confirm: PatternEntry[];
    alert: PatternEntry[];
  };
  paths: {
    zeroAccess: string[];
    alertAccess: string[];
    confirmAccess: string[];
    readOnly: string[];
    confirmWrite: string[];
    noDelete: string[];
  };
  projects: Record<string, unknown>;
}

type FileAction = 'read' | 'write' | 'delete';

// ── Pattern Loading ──

const USER_PATTERNS_PATH = paiPath('USER', 'SECURITY', 'PATTERNS.yaml');
const SYSTEM_PATTERNS_PATH = paiPath('DOCUMENTATION', 'Security', 'Patterns.example.yaml');

let patternsCache: PatternsConfig | null = null;

export function loadPatterns(): PatternsConfig | null {
  if (patternsCache) return patternsCache;

  let patternsPath: string | null = null;
  if (existsSync(USER_PATTERNS_PATH)) {
    patternsPath = USER_PATTERNS_PATH;
  } else if (existsSync(SYSTEM_PATTERNS_PATH)) {
    patternsPath = SYSTEM_PATTERNS_PATH;
  }

  if (!patternsPath) return null;

  try {
    const content = readFileSync(patternsPath, 'utf-8');
    patternsCache = parseYaml(content) as PatternsConfig;
    return patternsCache;
  } catch {
    return null;
  }
}

// ── Patterns Integrity Check ──

interface CanaryRecord {
  session_id: string;
  canary: string;
  timestamp: string;
  patternsHash?: string | null;
}

const obsDir = () => paiPath('MEMORY', 'OBSERVABILITY');

function checkPatternsIntegrity(sessionId: string | undefined): InspectionResult {
  if (!sessionId) return ALLOW;

  const canaryFile = join(obsDir(), `session-canary-${sessionId}.json`);
  if (!existsSync(canaryFile)) return ALLOW;

  let record: CanaryRecord;
  try {
    record = JSON.parse(readFileSync(canaryFile, 'utf-8')) as CanaryRecord;
  } catch {
    return ALLOW; // Can't read canary file — integrity check degrades gracefully
  }

  // No hash stored at session start (PATTERNS.yaml was absent then) → skip check
  if (!record.patternsHash) return ALLOW;

  // Hash the current PATTERNS.yaml content and compare
  try {
    // A hash was recorded at session start, so the file existed then. Gone now is the strongest
    // tamper signal there is, and the loader would silently fall back to the public example.
    if (!existsSync(USER_PATTERNS_PATH)) {
      return requireApproval(
        'PATTERNS.yaml deleted mid-session — security patterns integrity check failed',
        '[PAI SECURITY] ⚠️ Security patterns file (PATTERNS.yaml) was deleted after session start; the pipeline is running on the example defaults.\n\nThis may indicate a security incident. Proceed only if you removed it yourself.',
      );
    }
    const currentHash = createHash('sha256').update(readFileSync(USER_PATTERNS_PATH, 'utf-8')).digest('hex');
    if (currentHash !== record.patternsHash) {
      logSecurityEvent({
        timestamp: new Date().toISOString(),
        sessionId,
        eventType: 'alert',
        inspector: 'PatternInspector',
        tool: 'integrity-check',
        target: USER_PATTERNS_PATH,
        reason: 'PATTERNS.yaml hash mismatch — file modified since session start',
        actionTaken: 'Failing closed — requireApproval',
      });
      return requireApproval(
        'PATTERNS.yaml modified mid-session — security patterns integrity check failed',
        '[PAI SECURITY] ⚠️ Security patterns file (PATTERNS.yaml) was modified after session start.\n\nThis may indicate a security incident. Proceed only if you made this change intentionally.',
      );
    }
  } catch {
    // Fail closed (CLAUDE.md): a check that cannot run is indistinguishable from a bypass.
    return requireApproval('PATTERNS.yaml integrity check could not run', '[PAI SECURITY] ⚠️ Could not verify the security patterns file against its session-start hash.');
  }

  return ALLOW;
}

// ── Command Normalization ──

function stripEnvVarPrefix(command: string): string {
  return command.replace(
    /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)*/,
    ''
  );
}

// ── Pattern Matching ──

function matchesBashPattern(command: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, 'i').test(command);
  } catch {
    return command.toLowerCase().includes(pattern.toLowerCase());
  }
}

export function expandTilde(p: string): string {
  return p.startsWith('~') ? p.replace('~', homedir()) : p;
}

// Case-insensitive: macOS and Windows disks are case-insensitive by default, so ~/.SSH/id_x opens
// ~/.ssh/id_x there. On Linux this only also matches case variants of a protected path, which is safe.
export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const expandedPattern = expandTilde(pattern).toLowerCase();
  const normalizedPath = resolve(expandTilde(filePath)).toLowerCase();

  if (pattern.includes('*')) {
    let regexStr = expandedPattern
      .replace(/\*\*/g, '<<<DOUBLESTAR>>>')
      .replace(/\*/g, '<<<SINGLESTAR>>>')
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/<<<DOUBLESTAR>>>/g, '.*')
      .replace(/<<<SINGLESTAR>>>/g, '[^/]*');
    try {
      return new RegExp(`^${regexStr}$`, "i").test(normalizedPath);
    } catch {
      return false;
    }
  }

  return normalizedPath === expandedPattern ||
    normalizedPath.startsWith(expandedPattern.endsWith('/') ? expandedPattern : expandedPattern + '/');
}

// ── Action Detection ──

function getFileAction(toolName: string): FileAction | null {
  switch (toolName) {
    case 'Read': return 'read';
    case 'Write': return 'write';
    case 'Edit': return 'write';
    case 'MultiEdit': return 'write';
    default: return null;
  }
}

function extractFilePath(input: Record<string, unknown> | string): string {
  if (typeof input === 'string') return input;
  return (input?.file_path as string) || '';
}

function extractCommand(input: Record<string, unknown> | string): string {
  if (typeof input === 'string') return input;
  return (input?.command as string) || '';
}

// ── Bash Path Extraction ──
//
// paths.zeroAccess / alertAccess were only ever enforced for the Read/Write/Edit tools.
// The same file named inside a Bash command (`cat ~/.ssh/id_rsa`, `curl -d "$(cat
// ~/.ssh/id_rsa)"`, `curl -F f=@$HOME/.aws/credentials`) was never checked — a
// tool-asymmetry bypass found 2026-09-10 by synthetic-stdin probe. This pulls every
// absolute or home-rooted path token out of the command and runs it through the same
// path policy. Relative tokens are deliberately not extracted (too many false positives);
// bash.alert patterns still cover `.env`-style relative reads.
const BASH_PATH_TOKEN = /(?:~|\$HOME|\$\{HOME\})?\/[^\s'"`;|&()<>]+/g;

function extractPathTokens(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(BASH_PATH_TOKEN)) {
    let tok = m[0].replace(/[,:.]+$/, '');
    // Skip URL paths — "https://host/x" yields "//host/x"; a lone "/" or "//..." is not a file.
    if (tok.startsWith('//') || tok === '/') continue;
    tok = tok.replace(/^\$\{HOME\}|^\$HOME/, '~');
    out.push(tok);
  }
  return out;
}

// zeroAccess only: `cat ../.ssh/id_rsa` from ~/.claude names a key without a leading / or ~.
// The list is a few exact secrets, so resolving ./ and ../ tokens against the hook cwd (Claude
// Code runs hooks in the session cwd) adds no false positives the broad alert list would.
const BASH_RELATIVE_TOKEN = /(?:^|[\s='"@:])(\.\.?\/[^\s'"`;|&()<>]+)/g;
function extractRelativeTokens(command: string): string[] {
  return [...command.matchAll(BASH_RELATIVE_TOKEN)].map((m) => resolve(process.cwd(), m[1]));
}

function inspectBashPaths(command: string, config: PatternsConfig): InspectionResult {
  for (const tok of extractRelativeTokens(command)) {
    for (const p of (config.paths.zeroAccess || [])) {
      if (matchesPathPattern(tok, p)) return deny(`Zero access path in command: ${p}`);
    }
  }
  const tokens = extractPathTokens(command);
  if (tokens.length === 0) return ALLOW;
  for (const tok of tokens) {
    for (const p of (config.paths.zeroAccess || [])) {
      if (matchesPathPattern(tok, p)) return deny(`Zero access path in command: ${p}`);
    }
  }
  for (const tok of tokens) {
    for (const p of (config.paths.alertAccess || [])) {
      if (matchesPathPattern(tok, p)) return alert(`Env file access in command logged: ${p}`);
    }
  }
  return ALLOW;
}

// ── Bash writes to readOnly / confirmWrite paths ──
//
// SDR-security-pipeline (2026-10-04, found by cross-vendor audit): readOnly and confirmWrite were enforced
// only for file tools, so `sed -i … PATTERNS.yaml` or `cat > hooks/security/x.ts` via Bash went through.
// Detecting every way a shell can write is a blocklist that can't be completed, so this is an allowlist:
// a command that names a protected path passes only if every pipe segment starts with a known read-only
// command and nothing redirects into a file. Anything else is denied (readOnly) or asks (confirmWrite).
// Shell obfuscation can still evade it; SettingsIntegrityCheck at session start is the backstop.
const READ_ONLY_SEGMENT = /^(sudo\s+(-\S+\s+)*)?(cat|less|head|tail|grep|egrep|rg|wc|diff|cmp|ls|stat|file|bat|jq|yq|sha256sum|sha1sum|md5sum|readlink|realpath|basename|dirname|test|\[|git\s+(-C\s+\S+\s+)?(diff|log|show|status|blame|ls-files|check-ignore|add|commit|rev-parse))(\s|$)/;
const HARMLESS_REDIRECT = /\d*>&\d|\d*>\s*\/dev\/null/g;
const RELATIVE_PROTECTED_ROOTS = [join(homedir(), '.claude'), homedir()];

function relativePathTokens(command: string): string[] {
  return command.split(/[\s'"`;|&()<>=]+/).filter((t) =>
    t && !/^[-/~$]/.test(t) && !/^https?:/.test(t) && (t.includes('/') || /^settings(\.local)?\.json$/.test(t)));
}

/** Candidate absolute paths for a token, plus their symlink-resolved forms. */
function candidatePaths(tok: string, relative: boolean): string[] {
  const bases = relative ? RELATIVE_PROTECTED_ROOTS.map((r) => join(r, tok)) : [resolve(expandTilde(tok))];
  return bases.flatMap((p) => [p, realResolve(p)]);
}

function inspectBashProtectedWrites(command: string, config: PatternsConfig): InspectionResult {
  const readOnly = config.paths.readOnly || [];
  const confirmWrite = config.paths.confirmWrite || [];
  if (!readOnly.length && !confirmWrite.length) return ALLOW;
  const toks = [...extractPathTokens(command).map((t) => ({ t, rel: false })), ...relativePathTokens(command).map((t) => ({ t, rel: true }))];
  let hitReadOnly: string | null = null;
  let hitConfirm: string | null = null;
  for (const { t, rel } of toks) {
    for (const c of candidatePaths(t, rel)) {
      for (const p of readOnly) if (!hitReadOnly && matchesPathPattern(c, p)) hitReadOnly = p;
      for (const p of confirmWrite) if (!hitConfirm && matchesPathPattern(c, p)) hitConfirm = p;
    }
  }
  if (!hitReadOnly && !hitConfirm) return ALLOW;
  const stripped = command.replace(HARMLESS_REDIRECT, '');
  const readOnlyCommand = !/>/.test(stripped) && !SHELL_CHAIN_OPERATORS.test(stripped) &&
    stripped.split('|').every((seg) => READ_ONLY_SEGMENT.test(seg.trim()));
  if (readOnlyCommand) return ALLOW;
  if (hitReadOnly) return deny(`Read-only path in a command that may write it: ${hitReadOnly}`);
  return requireApproval(`Command may write a protected file: ${hitConfirm}`);
}

/** Follow symlinks through the deepest existing ancestor, so /tmp/link/x can't stand in for a protected path. */
export function realResolve(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try { return join(realpathSync(head), ...tail.reverse()); } catch { /* not there yet */ }
    const parent = dirname(head);
    if (parent === head) return p;
    tail.push(basename(head));
    head = parent;
  }
  return p;
}

// ── Inspection Logic ──

// Shell chaining operators that allow injecting a second command after a trusted prefix
const SHELL_CHAIN_OPERATORS = /&&|\|\||;|\n|\r|`/;

function inspectBash(command: string, config: PatternsConfig): InspectionResult {
  const normalized = stripEnvVarPrefix(command);
  if (!normalized) return ALLOW;

  // Zero-access paths are denied regardless of trusted-prefix — checked before the
  // trusted short-circuit so a trusted tool cannot be used as a read primitive.
  const pathResult = inspectBashPaths(normalized, config);
  if (pathResult.action === 'deny') return pathResult;

  // Writes to readOnly/confirmWrite paths, checked before the trusted short-circuit for the same reason.
  const writeResult = inspectBashProtectedWrites(normalized, config);
  if (writeResult.action !== 'allow') return writeResult;

  // Trusted patterns short-circuit ONLY when no shell chaining operators are present.
  // A trusted prefix followed by && malicious_suffix must fall through to full inspection.
  const hasChaining = SHELL_CHAIN_OPERATORS.test(normalized);
  if (!hasChaining) {
    for (const p of (config.bash.trusted || [])) {
      if (matchesBashPattern(normalized, p.pattern)) return ALLOW;
    }
  }

  for (const p of (config.bash.blocked || [])) {
    if (matchesBashPattern(normalized, p.pattern)) return deny(p.reason);
  }

  for (const p of (config.bash.confirm || [])) {
    if (matchesBashPattern(normalized, p.pattern)) return requireApproval(p.reason);
  }

  if (pathResult.action === 'alert') return pathResult;

  for (const p of (config.bash.alert || [])) {
    if (matchesBashPattern(normalized, p.pattern)) return alert(p.reason);
  }

  return ALLOW;
}

function inspectPath(filePath: string, action: FileAction, config: PatternsConfig): InspectionResult {
  const lexical = resolve(expandTilde(filePath));
  // Check the symlink-resolved path too: a link elsewhere must not stand in for a protected path.
  const real = realResolve(lexical);
  if (real !== lexical) {
    const viaLink = inspectPath(real, action, config);
    if (viaLink.action !== 'allow') return viaLink;
  }
  const normalized = lexical;

  for (const p of (config.paths.zeroAccess || [])) {
    if (matchesPathPattern(normalized, p)) return deny(`Zero access path: ${p}`);
  }

  for (const p of (config.paths.alertAccess || [])) {
    if (matchesPathPattern(normalized, p)) return alert(`Env file access logged: ${p}`);
  }

  for (const p of (config.paths.confirmAccess || [])) {
    if (matchesPathPattern(normalized, p)) return requireApproval(`Sensitive file access requires confirmation: ${p}`);
  }

  if (action === 'write') {
    for (const p of (config.paths.readOnly || [])) {
      if (matchesPathPattern(normalized, p)) return deny(`Read-only path: ${p}`);
    }

    for (const p of (config.paths.confirmWrite || [])) {
      if (matchesPathPattern(normalized, p)) return requireApproval(`Writing to protected file requires confirmation: ${p}`);
    }
  }

  if (action === 'delete') {
    for (const p of (config.paths.noDelete || [])) {
      if (matchesPathPattern(normalized, p)) return deny(`Cannot delete protected path: ${p}`);
    }
  }

  return ALLOW;
}

// ── Inspector Implementation ──

class PatternInspector implements Inspector {
  name = 'PatternInspector';
  priority = 100;

  inspect(ctx: InspectionContext): InspectionResult {
    const integrityCheck = checkPatternsIntegrity(ctx.sessionId);
    if (integrityCheck.action !== 'allow') return integrityCheck;

    const config = loadPatterns();
    if (!config) return deny('CRITICAL: Security patterns file missing — fail-closed');

    if (ctx.toolName === 'Bash') {
      const command = extractCommand(ctx.toolInput);
      return inspectBash(command, config);
    }

    const fileAction = getFileAction(ctx.toolName);
    if (fileAction) {
      const filePath = extractFilePath(ctx.toolInput);
      if (!filePath) return ALLOW;
      return inspectPath(filePath, fileAction, config);
    }

    return ALLOW;
  }
}

export function createPatternInspector(): Inspector {
  return new PatternInspector();
}

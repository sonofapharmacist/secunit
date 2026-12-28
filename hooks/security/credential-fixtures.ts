/**
 * credential-fixtures.ts — the one exception to EgressInspector's credential-write block.
 *
 * Code that detects or redacts secrets needs key-shaped fakes in its tests. The files where those
 * may be written are listed in USER/SECURITY/PATTERNS.yaml under `credentialFixtures`. That list is
 * private and the default is empty: no list, or an entry that is not usable, means no exception.
 * How to add one: DOCUMENTATION/Security/SecuritySystem.md, "Allowing fake credentials in tests".
 */
import { existsSync, lstatSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, resolve, sep } from 'path';
import { expandTilde, matchesPathPattern, realResolve } from './inspectors/PatternInspector';

export interface CredentialFixture {
  path: string;
  reason: string;
}

/** Folders the part of `pattern` before any wildcard must name: 2 below home, 3 from the root elsewhere. */
function isSpecific(pattern: string): boolean {
  const literal = expandTilde(pattern).split('*')[0];
  if (!isAbsolute(literal) || literal.split(sep).includes('..')) return false;
  const inHome = literal.startsWith(homedir() + sep);
  const segments = (inHome ? literal.slice(homedir().length) : literal).split(sep).filter(Boolean);
  // A trailing partial name (`~/code/app*`) is not a folder.
  const folders = literal.endsWith(sep) || !pattern.includes('*') ? segments.length : segments.length - 1;
  return folders >= (inHome ? 2 : 3);
}

function isUsable(entry: unknown): entry is CredentialFixture {
  const e = entry as Partial<CredentialFixture> | null;
  return typeof e?.path === 'string' && typeof e?.reason === 'string' && e.reason.trim() !== '' && isSpecific(e.path);
}

/** The listed reason why `filePath` may hold a key-shaped fake, or null when no usable entry covers it. */
export function credentialFixtureReason(filePath: unknown, entries: unknown): string | null {
  if (typeof filePath !== 'string' || !isAbsolute(filePath) || !Array.isArray(entries)) return null;
  // A dangling symlink resolves to nothing, but a write through it creates its target.
  if (!existsSync(filePath) && lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  // Matched where the write lands, never where it was named.
  const landsAt = realResolve(resolve(filePath));
  return entries.find((e): e is CredentialFixture => isUsable(e) && matchesPathPattern(landsAt, e.path))?.reason ?? null;
}

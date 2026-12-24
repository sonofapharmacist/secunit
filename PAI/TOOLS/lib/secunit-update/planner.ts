/**
 * planner.ts — decides what an update does to each file. Pure: no disk access.
 *
 * Rule for every unclear case: keep the user's copy and say so.
 */
import { classify, type Manifest } from './manifest'

export type Action =
  | 'add'            // new in this release, or missing
  | 'replace'        // unedited, and the release changed it
  | 'remove'         // unedited, and the release dropped it
  | 'conflict'       // edited here and changed in the release: keep theirs, save ours beside the backup
  | 'keep-dropped'   // edited here, dropped from the release: keep it
  | 'keep-deleted'   // the user deleted it: leave it deleted
  | 'symlink'        // reached through a symlink: never written

export interface Step { path: string; action: Action; security?: boolean }

export interface PlanInput {
  manifest: Manifest
  /** sha256 of the installed file, or null when it's missing */
  installed: (path: string) => string | null
  /** path → sha256 as shipped by the release on record, or null for installs that predate the record */
  record: Record<string, string> | null
  /** the symlink a path passes through, if any */
  symlinkOn?: (path: string) => string | null
  /** true when the user zone holding this path already exists */
  userZoneExists: (path: string) => boolean
  /** script paths that the new settings.json registers as hooks */
  registered: Set<string>
}

/** The part of the tree that decides whether a tool call is allowed. */
export const isSecurityPath = (path: string, registered: Set<string>) => path.startsWith('hooks/security/') || registered.has(path)

export function plan(input: PlanInput): Step[] {
  const { manifest, installed, record, registered } = input
  const steps: Step[] = []
  const shippedHashes = (path: string) => (Object.hasOwn(manifest.history.files, path) ? manifest.history.files[path] : [])
  const push = (path: string, action: Action) => {
    const link = input.symlinkOn?.(path)
    const step: Step = link ? { path: link, action: 'symlink' } : { path, action }
    if (link && steps.some((s) => s.action === 'symlink' && s.path === link)) return
    if (isSecurityPath(path, registered)) step.security = true
    steps.push(step)
  }

  for (const [path, file] of Object.entries(manifest.files)) {
    const now = installed(path)
    if (file.class === 'user') {
      if (now === null && !input.userZoneExists(path)) push(path, 'add')
      continue
    }
    if (now === file.sha256) continue
    const before = record && Object.hasOwn(record, path) ? record[path] : undefined
    if (now === null) {
      // A registered hook with no script fails on every call, so that one comes back.
      push(path, before !== undefined && !registered.has(path) ? 'keep-deleted' : 'add')
    } else if (file.class === 'generated' || shippedHashes(path).includes(now)) {
      push(path, 'replace')
    } else if (file.class === 'runtime') {
      continue
    } else {
      // Edited. It's a conflict only if the release changed the file too. Without a record we know that
      // for certain only when every release shipped the same content.
      const unchanged = before !== undefined
        ? before === file.sha256
        : shippedHashes(path).length > 0 && shippedHashes(path).every((h) => h === file.sha256)
      if (!unchanged) push(path, 'conflict')
    }
  }

  // On a case-insensitive disk an old spelling can be the same file as a new one.
  const current = new Set(Object.keys(manifest.files).map((p) => p.toLowerCase()))
  for (const path of Object.keys(manifest.history.files)) {
    if (Object.hasOwn(manifest.files, path) || current.has(path.toLowerCase()) || classify(path) === 'user') continue
    const now = installed(path)
    if (now === null) continue
    // settings.json may still point at this script, so dropping it would leave a dead hook behind.
    if (registered.has(path)) push(path, 'keep-dropped')
    else if (shippedHashes(path).includes(now)) push(path, 'remove')
    else if (classify(path) === 'code') push(path, 'keep-dropped')
  }
  return steps
}

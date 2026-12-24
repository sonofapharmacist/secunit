#!/usr/bin/env bun
/**
 * mutate.ts — breaks the updater on purpose, one rule at a time, and expects the tests to notice.
 *
 *   bun PAI/TOOLS/lib/secunit-update/mutate.ts
 *
 * Works on a temporary copy. Exit 0 when every break turns a test red.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const MUTATIONS: Array<[name: string, file: string, from: string, to: string]> = [
  ['overwrite edited files', 'planner.ts', `if (!unchanged) push(path, 'conflict')`, `if (!unchanged) push(path, 'replace')`],
  ['remove edited files that were dropped', 'planner.ts', `else if (classify(path) === 'code') push(path, 'keep-dropped')`, `else push(path, 'remove')`],
  ['update user zones', 'planner.ts', `if (file.class === 'user') {`, `if (false) {`],
  ['bring deleted files back', 'planner.ts', `before !== undefined && !registered.has(path) ? 'keep-deleted' : 'add'`, `'add'`],
  ['ignore symlinks', 'planner.ts', `const link = input.symlinkOn?.(path)`, `const link = null as string | null`],
  ['stop marking security conflicts', 'planner.ts', `if (isSecurityPath(path, registered)) step.security = true`, ``],
  ['accept paths outside the root', 'manifest.ts', `if (bad) throw`, `if (false) throw`],
  ['drop user hooks', 'settings-merge.ts', `[...ours, ...(Array.isArray(own[event]) ? own[event] : [])]`, `ours`],
  ['keep retired hooks', 'settings-merge.ts', `!wasShipped('/hooks', h) && `, ``],
  ['touch permissions', 'settings-merge.ts', `new Set(['permissions', 'model', 'theme'])`, `new Set(['model', 'theme'])`],
  ['replace user values', 'settings-merge.ts', `        out[key] = value\n        if (offered`, `        out[key] = offered ? next : value\n        if (offered`],
  ['treat a first install as an update', 'settings-merge.ts', `isObject(user.pai) ? shipped : {}`, `shipped`],
  ['skip the clone check', 'apply.ts', `if (damaged.length > 0)`, `if (false)`],
  ['skip restoring after a failure', 'apply.ts', `    restore(opts, dir, journal)\n    throw new Error('the update failed`, `    throw new Error('the update failed`],
  ['skip recovery after a kill', 'apply.ts', `for (const { dir, journal } of dead.reverse()) restore(opts, dir, journal)`, ``],
  ['reuse one backup folder', 'apply.ts', "`${stamp}_${p.from ?? 'none'}-to-${p.manifest.version}`", `'backup'`],
  ['stamp the version first', 'apply.ts', `    for (const f of files) {\n      step(`, `    if (p.settingsChanged) writeAtomic(settingsFile(root), merged)\n    for (const f of files) {\n      if (f.path === 'never') step(`],
  ['lose edits made before an undo', 'apply.ts', `if (now !== null && now !== f.hash) copyInto(live, join(dir, 'after', f.path))`, ``],
  ['ignore the lock', 'apply.ts', `if (isUpdateRunning(pid)) throw`, `if (false) throw`],
  ['trust any living process in the lock', 'apply.ts', `/^\\S*bun\\S* (run )?\\S*SecunitUpdate\\.ts( |$)/m.test(r.stdout.trim())`, `r.stdout.length > 0`],
  ['swap hook entry points first', 'apply.ts', `swapOrder(a.path) - swapOrder(b.path)`, `swapOrder(b.path) - swapOrder(a.path)`],
]

const results = await Promise.all(MUTATIONS.map(async ([name, file, from, to]) => {
  const dir = mkdtempSync(join(tmpdir(), 'secunit-mutate-'))
  try {
    cpSync(import.meta.dir, dir, { recursive: true })
    const text = readFileSync(join(dir, file), 'utf-8')
    if (text.split(from).length !== 2) return `STALE   ${name}: its target text is no longer in ${file}`
    writeFileSync(join(dir, file), text.replace(from, () => to))
    const run = Bun.spawn([process.execPath, 'test', dir], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    return (await run.exited) === 0 ? `MISSED  ${name}` : `caught  ${name}`
  } finally { rmSync(dir, { recursive: true, force: true }) }
}))
console.log(results.join('\n'))
process.exit(results.every((r) => r.startsWith('caught')) ? 0 : 1)

#!/usr/bin/env bun
/**
 * SecunitUpdate.ts — installs or updates secunit from a clone. install.sh runs it; you rarely need to.
 *
 *   bash install.sh              install, or update an existing install
 *   bash install.sh --check      show what would change, write nothing
 *   bash install.sh --rollback   undo the last update
 *
 * It replaces files nobody edited, keeps the ones you did, and backs up everything it touches.
 * Built-ins only: it runs from the clone, before any dependency exists.
 *
 * Exit: 0 done (or nothing to do) · 1 failed, previous version still in place · 2 bad arguments
 */
import { spawnSync } from 'child_process'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { apply, mergedSettingsFile, prepare, recoverInterrupted, rollback, withLock, type Options, type Prepared } from './lib/secunit-update/apply'
import type { Action } from './lib/secunit-update/planner'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
function value(name: string): string | undefined {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}
const known = new Set(['--check', '--rollback', '--yes', '--source', '--root'])
const usage = 'Usage: bash install.sh [--check | --rollback] [--yes]'
// An unquoted empty variable leaves the flag on its own, and the argument after it may be another flag.
// A quoted empty one passes "", which resolve() would turn into the current directory.
const missing = args.find((a, i) => ['--source', '--root'].includes(a) && (i === args.length - 1 || args[i + 1] === '' || args[i + 1].startsWith('--')))
const unknown = args.filter((a, i) => !known.has(a) && !['--source', '--root'].includes(args[i - 1]))
if (missing) { console.error(`${missing} needs a value\n${usage}`); process.exit(2) }
if (unknown.length > 0 || (flag('--check') && flag('--rollback'))) {
  console.error(`${usage}${unknown.length ? `\nUnknown: ${unknown.join(' ')}` : ''}`)
  process.exit(2)
}

const opts: Options = {
  source: resolve(value('--source') ?? join(import.meta.dir, '..', '..')),
  root: resolve(value('--root') ?? join(homedir(), '.claude')),
  log: (line) => console.log(line),
  installDeps: (dir) => {
    const run = (...a: string[]) => spawnSync(process.execPath, ['install', ...a], { cwd: dir, encoding: 'utf-8', stdio: 'pipe' })
    let r = run('--frozen-lockfile')
    if (r.status !== 0) r = run()
    if (r.status !== 0) throw new Error(`bun install failed in ${dir}: ${(r.stderr || r.error?.message || '').trim().slice(-400)}`)
  },
}

function list(title: string, items: string[], max = 15) {
  if (items.length === 0) return
  console.log(`\n${title}`)
  for (const i of items.slice(0, max)) console.log(`  ${i}`)
  if (items.length > max) console.log(`  ... and ${items.length - max} more`)
}

function report(p: Prepared) {
  const of = (...actions: Action[]) => p.steps.filter((s) => actions.includes(s.action))
  const paths = (...actions: Action[]) => of(...actions).map((s) => s.path)
  console.log(`secunit ${p.from ?? '(not installed)'} → ${p.manifest.version}`)
  console.log(`  ${of('add').length} new, ${of('replace').length} updated, ${of('remove').length} removed, settings ${p.settingsChanged ? 'updated' : p.settingsHeld ? 'NOT updated (symlink)' : 'unchanged'}`)
  if (p.settingsHeld) {
    console.log(`\n🚨 SECURITY: settings.json is a symlink, so secunit doesn't write it, and this release's hook and setting changes are NOT active.\n  The merged settings are saved in ${mergedSettingsFile(opts.root)}. Copy them to where the link points, then restart Claude Code.`)
  }
  const security = p.steps.filter((s) => s.security && (s.action === 'conflict' || s.action === 'symlink' || s.action === 'keep-deleted')).map((s) => s.path)
  if (security.length + p.merge.hooksNotApplied.length > 0) {
    list('🚨 SECURITY: these keep your version, so this release\'s fixes to them are NOT active:', [...security, ...p.merge.hooksNotApplied], 50)
  }
  list('Edited by you and changed in this release. Your copy stays; ours is saved with the backup:', of('conflict').filter((s) => !s.security).map((s) => s.path))
  list('No longer part of secunit, but you edited them, so they stay:', paths('keep-dropped'))
  list('You deleted these, so they stay deleted:', of('keep-deleted').filter((s) => !s.security).map((s) => s.path))
  list('Symlinks. secunit doesn\'t write through them, so update what they point to yourself:', of('symlink').filter((s) => !s.security).map((s) => s.path))
  list('Your own settings, kept (secunit ships a different value):', p.merge.kept)
}

function main(): number {
  if (flag('--rollback')) {
    const r = withLock(opts.root, () => rollback(opts))
    if (r.interrupted) console.log(`The last update, to ${r.from}, had stopped halfway. That's the one undone; nothing before it was touched.`)
    console.log(`Undid ${r.from}. You're back on ${r.to ?? 'your setup from before secunit'}.\nAnything you changed since then is in ${join(r.dir, 'after')}.\nRestart Claude Code.`)
    return 0
  }
  if (flag('--check')) {
    const p = prepare(opts)
    if (p.interrupted) console.log('An earlier update stopped halfway. Running install.sh will undo it, then start again.\n')
    report(p)
    console.log('\nNothing was changed. Run install.sh without --check to apply this.')
    return 0
  }
  return withLock(opts.root, () => {
    if (recoverInterrupted(opts).length > 0) console.log('An earlier update stopped halfway, so it was undone first.\n')
    const p = prepare(opts)
    report(p)
    if (p.from !== null && process.stdin.isTTY && !flag('--yes') && !/^(y|yes|)$/i.test((prompt('\nApply this update? [Y/n]') ?? '').trim())) {
      console.log('Nothing was changed.')
      return 0
    }
    const backup = apply(opts, p)
    if (!backup) { console.log('\nAlready up to date.'); return 0 }
    console.log(`\n✓ secunit ${p.manifest.version} is in place. Backup: ${backup}`)
    if (p.from !== null) console.log('  To undo it: bash install.sh --rollback')
    return 0
  })
}

try { process.exit(main()) } catch (e) {
  console.error(`✗ ${(e as Error).message}`)
  process.exit(1)
}

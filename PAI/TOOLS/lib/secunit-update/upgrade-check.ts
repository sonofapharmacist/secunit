#!/usr/bin/env bun
/**
 * upgrade-check.ts — one real upgrade without Docker, for machines such as a macOS CI runner.
 *
 *   bun upgrade-check.ts <old-release-dir> <new-release-dir>
 *
 * Installs the old release with its own installer into a temporary home, adds user edits, updates with
 * /bin/bash (3.2 on macOS), checks the result, then undoes it. Your real home isn't touched.
 */
import { spawnSync } from 'child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { snapshot } from './apply.fixture'
import { hashFile, parseManifest } from './manifest'

const [oldDir, newDir] = process.argv.slice(2).map((p) => resolve(p))
const home = realpathSync(mkdtempSync(join(tmpdir(), 'secunit-upgrade-')))
const root = join(home, '.claude'), clone = join(root, 'secunit'), settingsFile = join(root, 'settings.json')
let failed = 0
const check = (name: string, ok: boolean, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failed++ }
const install = (...args: string[]) => spawnSync('/bin/bash', [join(clone, 'install.sh'), ...args], {
  encoding: 'utf-8', stdio: 'pipe', cwd: home,
  env: { ...process.env, HOME: home, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, SECUNIT_SKIP_TOOLS: '1', SECUNIT_SKIP_WHETSTONE: '1' },
})
const tree = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([p]) => !/(^|\/)node_modules\//.test(p) && !p.startsWith('secunit/') && p !== 'hooks/bun.lock'))
const hookCommands = (file: string) => new Set(Object.values(JSON.parse(readFileSync(file, 'utf-8')).hooks as Record<string, { hooks?: { command?: string }[] }[]>)
  .flat().flatMap((g) => (g.hooks ?? []).map((h) => h.command ?? '')).filter(Boolean))
const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b)

try {
  console.log(spawnSync('/bin/bash', ['--version'], { encoding: 'utf-8' }).stdout.split('\n')[0])
  mkdirSync(root); writeFileSync(settingsFile, '{"theme":"dark"}'); cpSync(oldDir, clone, { recursive: true, verbatimSymlinks: true })
  let r = install(); check('old installer ran', r.status === 0, r.stderr.slice(-400))
  // Nothing below means anything without a finished old install. Stop here instead of
  // failing later on a half-written settings.json.
  if (r.status !== 0) throw new Error('the old release did not install on this machine, so there is nothing to upgrade from')
  const mine = { hooks: [{ type: 'command', command: '/x/mine.sh' }] }
  const s = JSON.parse(readFileSync(settingsFile, 'utf-8')); s.hooks.Stop.push(mine); writeFileSync(settingsFile, JSON.stringify(s))
  appendFileSync(join(root, 'CLAUDE.md'), 'my rule\n'); writeFileSync(join(root, 'PAI/USER/About-me.md'), 'me')
  const before = tree()
  // Releases from 0.13.0 on install with the updater, which leaves its own .secunit/ behind.
  // --check must not create it or change it; whether it was already there depends on the old release.
  const hadState = existsSync(join(root, '.secunit'))

  rmSync(clone, { recursive: true }); cpSync(newDir, clone, { recursive: true, verbatimSymlinks: true })
  r = install('--check'); check('--check changes nothing', r.status === 0 && same(tree(), before) && existsSync(join(root, '.secunit')) === hadState, r.stderr.slice(-400))
  r = install(); check('update exits 0', r.status === 0, (r.stdout + r.stderr).slice(-600))
  const m = parseManifest(readFileSync(join(clone, 'secunit-manifest.json'), 'utf-8'))
  const bad = Object.entries(m.files).filter(([p, f]) => f.class !== 'user' && p !== 'CLAUDE.md' && (!existsSync(join(root, p)) || hashFile(join(root, p)) !== f.sha256)).map(([p]) => p)
  check('every unedited file matches the release', bad.length === 0, bad.slice(0, 5).join(', '))
  // A hook the release stopped registering must stop running for people who already have it (0.13.4 drops one for safety).
  const shipped = hookCommands(join(newDir, 'settings.json')), active = hookCommands(settingsFile)
  const stale = [...hookCommands(join(oldDir, 'settings.json'))].filter((c) => !shipped.has(c) && active.has(c))
  check('hooks the release dropped are unregistered', stale.length === 0, stale.join(', '))
  const after = JSON.parse(readFileSync(settingsFile, 'utf-8'))
  check('own hook, edit and user file stay', JSON.stringify(after.hooks.Stop).includes('/x/mine.sh') && readFileSync(join(root, 'CLAUDE.md'), 'utf-8').endsWith('my rule\n') && existsSync(join(root, 'PAI/USER/About-me.md')))
  check('shows the new version', after.pai.version === m.version)
  r = install(); check('second run has nothing to do', r.stdout.includes('Already up to date'), r.stdout.slice(-300))
  r = install('--rollback'); check('--rollback restores everything', r.status === 0 && same(tree(), before), r.stderr.slice(-400))
} catch (e) {
  console.log(`  FAIL  stopped: ${(e as Error).message}`); failed++
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(failed ? 1 : 0)

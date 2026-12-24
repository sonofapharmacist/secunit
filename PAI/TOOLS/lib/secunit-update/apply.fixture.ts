/** Shared by apply.test.ts and the child process it kills. Everything lives under a temporary folder. */
import { mkdirSync, readdirSync, lstatSync, readFileSync, readlinkSync, writeFileSync, chmodSync } from 'fs'
import { dirname, join } from 'path'
import { apply, prepare, recoverInterrupted, rollback, withLock, type Options } from './apply'
import { addRelease, classify, emptyHistory, MANIFEST_NAME, serializeManifest, sha256 } from './manifest'

export type Files = Record<string, string>
export function write(root: string, files: Files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), text)
    if (/\.hook\.ts$/.test(p)) chmodSync(join(root, p), 0o755)
  }
}
const cmd = (name: string) => ({ type: 'command', command: `$HOME/.claude/hooks/${name}` })
const gate = (v: string) => `import { rule } from './security/rule'\nif (!rule) process.exit(1)\nconsole.log('gate ${v}')\n`

export const V1: Files = {
  'hooks/SecurityPipeline.hook.ts': gate('1'), 'hooks/security/rule.ts': 'export const rule = 1\n', 'hooks/package.json': '{"v":1}',
  'PAI/TOOLS/package.json': '{"v":1}', 'PAI/TOOLS/tool.ts': 'tool 1', 'PAI/TOOLS/same.ts': 'same', 'PAI/TOOLS/dropped.ts': 'dropped', 'PAI/TOOLS/old/gone.ts': 'gone',
  'PAI/USER/About.md': 'scaffold', 'PAI/MEMORY/README.md': 'memory', 'CLAUDE.md': 'doctrine 1',
}
export const V2: Files = {
  'hooks/SecurityPipeline.hook.ts': `import { extra } from './security/extra'\n${gate('2')}if (!extra) process.exit(1)\n`, 'hooks/security/rule.ts': 'export const rule = 2\n', 'hooks/security/extra.ts': 'export const extra = 1\n', 'hooks/package.json': '{"v":2}',
  'PAI/TOOLS/package.json': '{"v":1}', 'PAI/TOOLS/tool.ts': 'tool 2', 'PAI/TOOLS/same.ts': 'same', 'PAI/TOOLS/new.ts': 'new',
  'PAI/USER/About.md': 'scaffold 2', 'PAI/MEMORY/README.md': 'memory 2', 'CLAUDE.md': 'doctrine 2',
}
export const S1 = { pai: { version: '1' }, statusLine: { command: 'ours' }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [cmd('SecurityPipeline.hook.ts'), cmd('Retired.hook.ts')] }] } }
export const S2 = { pai: { version: '2' }, statusLine: { command: 'ours 2' }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [cmd('SecurityPipeline.hook.ts')] }] } }

export function release(dir: string, version: string, files: Files, settings: object, past: Array<[string, Files, object]>) {
  const history = emptyHistory()
  for (const [v, f, s] of past) addRelease(history, v, Object.fromEntries(Object.entries(f).map(([p, t]) => [p, sha256(t)])), s)
  write(dir, files)
  write(dir, {
    'settings.json': JSON.stringify(settings),
    [MANIFEST_NAME]: serializeManifest({ format: 1, version, history, files: Object.fromEntries(Object.entries(files).map(([p, t]) => [p, { sha256: sha256(t), class: classify(p) }])) }),
  })
}

export const options = (source: string, root: string, extra: Partial<Options> = {}): Options => ({
  source, root, log: () => {}, installDeps: (dir) => write(dir, { 'node_modules/marker': readFileSync(join(dir, 'package.json'), 'utf-8') }), ...extra,
})
export const update = (o: Options) => withLock(o.root, () => { recoverInterrupted(o); return apply(o, prepare(o)) })

/** Every file with its content, mode and link target. The updater's own folder is left out unless asked for. */
export function snapshot(root: string, withState = false, rel = ''): Files {
  const out: Files = {}
  for (const name of readdirSync(join(root, rel)).sort()) {
    const p = rel ? `${rel}/${name}` : name
    if (p === '.secunit' && !withState) continue
    const st = lstatSync(join(root, p))
    if (st.isSymbolicLink()) out[p] = `-> ${readlinkSync(join(root, p))}`
    else if (st.isDirectory()) Object.assign(out, snapshot(root, withState, p))
    else out[p] = `${(st.mode & 0o777).toString(8)} ${readFileSync(join(root, p), 'utf-8')}`
  }
  return out
}

// Child mode: bun apply.fixture.ts <source> <root> <n> [rollback] dies without warning just before its nth disk change.
if (import.meta.main) {
  const [source, root, n, mode] = process.argv.slice(2)
  let count = 0
  const o = options(source, root, { onStep: () => { if (++count === Number(n)) process.kill(process.pid, 'SIGKILL') } })
  if (mode === 'rollback') withLock(root, () => rollback(o))
  else update(o)
  console.log('finished')
}

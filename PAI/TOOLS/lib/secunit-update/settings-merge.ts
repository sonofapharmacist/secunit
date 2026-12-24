/**
 * settings-merge.ts — three-way merge of the shipped settings.json into the user's. Pure.
 *
 * A value belongs to secunit only if some release shipped exactly that value. Everything else is the
 * user's and stays. On a first install nothing in the file is ours yet, so every existing value stays.
 */
import { ATOMIC, canonical, isObject, isPrimitiveList, pointer } from './manifest'

type Json = Record<string, unknown>
interface Hook { type?: string; command?: string; url?: string; [k: string]: unknown }
interface Group { matcher?: string; hooks?: Hook[]; [k: string]: unknown }

/** Never read, changed or seeded: adding permissions here would widen them without consent. */
export const USER_OWNED = new Set(['permissions', 'model', 'theme', 'skipDangerousModePermissionPrompt', 'skipAutoPermissionPrompt'])

export interface MergeResult {
  settings: Json
  /** Places where the user's value was kept although the release ships a different one */
  kept: string[]
  /** Hooks the user edited or removed, so the release version isn't active */
  hooksNotApplied: string[]
}

/**
 * @param shipped  history.settings from the manifest
 * @param base     the template the last recorded update installed, or null
 */
export function mergeSettings(user: Json, template: Json, shipped: Record<string, string[]>, base: Json | null): MergeResult {
  const known = isObject(user.pai) ? shipped : {}
  const kept: string[] = []
  const hooksNotApplied: string[] = []
  const wasShipped = (at: string, value: unknown) => Object.hasOwn(known, at) && known[at].includes(canonical(value))
  const shippedUnder = (at: string) => Object.keys(known).some((k) => k.startsWith(`${at}/`))

  function mergeList(mine: unknown[], theirs: unknown[], old: unknown, at: string): unknown[] {
    // An autoMode list with nothing of ours in it is the user's own trust boundary. Leave it alone.
    if (at.startsWith('/autoMode/') && !mine.some((x) => wasShipped(at, x))) return mine
    const has = (list: unknown[], x: unknown) => list.some((y) => canonical(y) === canonical(x))
    const add = theirs.filter((x) => has(mine, x) || !(isPrimitiveList(old) && has(old, x)))
    const own = mine.filter((x) => !wasShipped(at, x) && !has(theirs, x))
    const merged = [...add, ...own]
    return merged.length === mine.length && merged.every((x) => has(mine, x)) ? mine : merged
  }

  function mergeObject(mine: Json, theirs: Json, old: Json | null, at: string): Json {
    const out: Json = {}
    for (const [key, value] of Object.entries(mine)) {
      const here = pointer(at, key)
      const offered = Object.hasOwn(theirs, key)
      const next = theirs[key]
      const before = old?.[key]
      if (at === '' && USER_OWNED.has(key)) out[key] = value
      else if (here === '/hooks' && isObject(value)) out[key] = mergeHooks(value as Record<string, Group[]>, (next ?? {}) as Record<string, Group[]>, (before ?? null) as Record<string, Group[]> | null)
      else if (isObject(value) && !ATOMIC.has(here) && (isObject(next) || (!offered && shippedUnder(here)))) {
        const merged = mergeObject(value, (next ?? {}) as Json, isObject(before) ? before : null, here)
        if (offered || Object.keys(merged).length > 0) out[key] = merged
      } else if (isPrimitiveList(value) && (isPrimitiveList(next) || (!offered && Object.hasOwn(known, here)))) {
        const merged = mergeList(value, (next ?? []) as unknown[], before, here)
        if (offered || merged.length > 0) out[key] = merged
      } else if (wasShipped(here, value)) {
        if (offered) out[key] = next
      } else {
        out[key] = value
        if (offered && canonical(value) !== canonical(next)) kept.push(here.slice(1))
      }
    }
    for (const [key, next] of Object.entries(theirs)) {
      if (Object.hasOwn(mine, key) || (at === '' && USER_OWNED.has(key))) continue
      if (old && Object.hasOwn(old, key)) kept.push(`${pointer(at, key).slice(1)} (removed by you)`)
      else out[key] = next
    }
    return out
  }

  function mergeHooks(mine: Record<string, Group[]>, theirs: Record<string, Group[]>, old: Record<string, Group[]> | null) {
    const id = (h: Hook) => `${h.type ?? ''} ${h.command ?? h.url ?? canonical(h)}`
    const slots = (hooks: Record<string, Group[]> | null) => {
      const seen = new Set<string>()
      for (const [event, groups] of Object.entries(hooks ?? {})) for (const g of groups) for (const h of g.hooks ?? []) seen.add(canonical([event, g.matcher ?? '', id(h)]))
      return seen
    }
    const out: Record<string, Group[]> = {}
    const oldSlots = slots(old)
    const theirEntries = new Set(Object.values(theirs).flat().flatMap((g) => (g.hooks ?? []).map(canonical)))
    // event → matcher → hooks the release ships there. A hook the release ships in this event only under
    // other matchers is the user's own registration next to ours, not a stale copy of ours.
    const theirMatchers = new Map<string, Map<string, string[]>>()
    for (const [event, groups] of Object.entries(theirs)) {
      if (!Array.isArray(groups)) continue
      const byMatcher = new Map<string, string[]>()
      for (const g of groups) for (const h of g.hooks ?? []) {
        const key = canonical(g.matcher ?? '')
        byMatcher.set(key, [...(byMatcher.get(key) ?? []), canonical(h)])
      }
      theirMatchers.set(canonical(event), byMatcher)
    }
    const own: Record<string, Group[]> = {}
    for (const [event, groups] of Object.entries(mine)) {
      if (!Array.isArray(groups)) { own[event] = groups; continue }
      const here = theirMatchers.get(canonical(event))
      own[event] = groups.flatMap((g) => {
        if (!Array.isArray(g?.hooks)) return [g]
        const underMatcher = here?.get(canonical(g.matcher ?? ''))
        const hooks = g.hooks.filter((h) => {
          const entry = canonical(h)
          // Under a matcher our last install used, it's our stale copy (the release moved the hook), not the user's.
          const ourOldSlot = oldSlots.has(canonical([event, g.matcher ?? '', id(h)]))
          if (here && [...here.values()].some((list) => list.includes(entry))) return !underMatcher?.includes(entry) && !ourOldSlot
          return !wasShipped('/hooks', h) && !theirEntries.has(entry)
        })
        return hooks.length > 0 ? [{ ...g, hooks }] : []
      })
    }
    const ownSlots = slots(own), mineSlots = slots(mine)
    for (const event of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const ours = (theirs[event] ?? []).flatMap((g) => {
        const hooks = (g.hooks ?? []).filter((h) => {
          const slot = canonical([event, g.matcher ?? '', id(h)])
          const edited = ownSlots.has(slot)
          const removed = oldSlots.has(slot) && !mineSlots.has(slot)
          if (edited || removed) hooksNotApplied.push(`${event}${g.matcher ? ` (${g.matcher})` : ''}: ${h.command ?? h.url} — ${edited ? 'you edited it' : 'you removed it'}`)
          return !edited && !removed
        })
        return hooks.length > 0 ? [{ ...g, hooks }] : []
      })
      const all = [...ours, ...(Array.isArray(own[event]) ? own[event] : [])]
      if (all.length > 0) out[event] = all
    }
    return out
  }

  const settings = mergeObject(user, template, base, '')
  if (isObject(template.pai)) settings.pai = { ...(isObject(settings.pai) ? settings.pai : {}), ...template.pai }
  return { settings, kept: kept.filter((k) => !k.startsWith('pai/')), hooksNotApplied }
}

/** Install-relative paths of the scripts a settings object registers as hooks. */
export function registeredScripts(settings: Json): Set<string> {
  const found = new Set<string>()
  for (const groups of Object.values((settings.hooks ?? {}) as Record<string, Group[]>)) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) for (const h of g?.hooks ?? []) {
      for (const m of (h.command ?? '').matchAll(/\.claude\/([\w./-]+\.(?:ts|sh|js))/g)) found.add(m[1])
    }
  }
  return found
}

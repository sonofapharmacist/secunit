import { describe, expect, test } from 'bun:test'
import { filterSkillRoutingLines, leakedSkillNames } from './skill-routing-filter'

const WORK = new Set(['client-skill'])
const doc = (items: string) => `version: 1\nskills:\n${items}\n`

describe('filterSkillRoutingLines', () => {
  test('drops a double-quoted, single-quoted or bare work-client item and keeps the rest', () => {
    for (const q of ['"', "'", '']) {
      const out = filterSkillRoutingLines(doc(`  - name: ${q}client-skill${q}\n    tier: smart\n  - name: Research\n    tier: standard`), WORK)
      expect(out).not.toBeNull()
      expect(out).not.toContain('client-skill')
      expect(out).toContain('name: Research')
    }
  })

  test('handles list items at column 0 (review finding dc92b2a8 shape)', () => {
    const out = filterSkillRoutingLines(doc(`- name: 'client-skill'\n  tier: smart\n- name: Research\n  tier: standard`), WORK)
    expect(out).not.toContain('client-skill')
    expect(out).toContain('name: Research')
  })

  test('a spelling the line filter cannot see fails closed instead of shipping the name', () => {
    // name is not the first key, and flow style: the line regex misses both.
    expect(filterSkillRoutingLines(doc(`  - tier: smart\n    name: client-skill`), WORK)).toBeNull()
    expect(filterSkillRoutingLines(doc(`  - { name: client-skill, tier: smart }`), WORK)).toBeNull()
  })

  test('a nested list inside a dropped item stays dropped (review finding b4c11152)', () => {
    const out = filterSkillRoutingLines(doc(`  - name: client-skill\n    triggers:\n      - acme quarterly report\n      - acme sso migration\n    tier: smart\n  - name: Research\n    triggers:\n      - look up\n    tier: standard`), WORK)
    expect(out).not.toBeNull()
    expect(out).not.toContain('acme')
    expect(out).not.toContain('tier: smart')
    expect(out).toContain('name: Research')
    expect(out).toContain('- look up')
  })

  test('a dropped item ends at the next top-level key', () => {
    const out = filterSkillRoutingLines(`skills:\n- name: client-skill\n  triggers:\n  - acme\nversion: 1\n`, WORK)
    expect(out).not.toContain('acme')
    expect(out).toContain('version: 1')
  })

  test('output that does not parse fails closed', () => {
    expect(filterSkillRoutingLines('skills:\n  - name: Research\n    tier: "unbalanced', WORK)).toBeNull()
  })
})

describe('leakedSkillNames', () => {
  test('finds a work-client name as a value or a key at any depth', () => {
    expect(leakedSkillNames({ a: [{ b: 'client-skill' }] }, WORK)).toEqual(['client-skill'])
    expect(leakedSkillNames({ routes: { 'client-skill': 1 } }, WORK)).toEqual(['client-skill'])
    expect(leakedSkillNames({ skills: [{ name: 'Research' }] }, WORK)).toEqual([])
  })
})

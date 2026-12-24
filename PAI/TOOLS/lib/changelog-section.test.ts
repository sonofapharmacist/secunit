import { describe, expect, test } from 'bun:test'
import { changelogProblems, changelogSection, githubRepoSlug } from './changelog-section'

const CL = [
  '# Changelog', '', '## [Unreleased]', '', '---', '',
  '## [0.9.0] — 2026-09-28', '', 'Intro line.', '', '### Security', '- **Fix A.** detail', '', '---', '',
  '## [0.8.1] — 2026-09-27', '', '### Security', '- older', '',
].join('\n')

describe('changelogSection', () => {
  test('returns the section body between its heading and the next version', () => {
    const s = changelogSection(CL, '0.9.0')!
    expect(s.startsWith('Intro line.')).toBe(true)
    expect(s).toContain('- **Fix A.** detail')
    expect(s).not.toContain('0.8.1')
    expect(s).not.toContain('---')
  })
  test('last section runs to end of file', () => {
    expect(changelogSection(CL, '0.8.1')).toBe('### Security\n- older')
  })
  test('missing version → null', () => expect(changelogSection(CL, '1.0.0')).toBeNull())
  test('dots are literal (0.9.0 does not match 0x9y0)', () => {
    expect(changelogSection('## [0x9y0]\nbody', '0.9.0')).toBeNull()
  })
})

describe('githubRepoSlug', () => {
  test('scp-style', () => expect(githubRepoSlug('git@github.com:owner/repo.git')).toBe('owner/repo'))
  test('ssh://', () => expect(githubRepoSlug('ssh://git@github.com/owner/repo.git')).toBe('owner/repo'))
  test('https without .git', () => expect(githubRepoSlug('https://github.com/owner/repo')).toBe('owner/repo'))
  test('non-GitHub → null', () => expect(githubRepoSlug('ssh://git@forge.example:2222/owner/repo.git')).toBeNull())
  test('ssh:// with port', () => expect(githubRepoSlug('ssh://git@github.com:22/owner/repo.git')).toBe('owner/repo'))
  test('ssh:// with other numeric port', () => expect(githubRepoSlug('ssh://git@github.com:2222/owner/repo.git')).toBe('owner/repo'))
  test('scp-style without .git', () => expect(githubRepoSlug('git@github.com:owner/repo')).toBe('owner/repo'))
  test('https with .git', () => expect(githubRepoSlug('https://github.com/owner/repo.git')).toBe('owner/repo'))
  test('https trailing slash, no .git', () => expect(githubRepoSlug('https://github.com/owner/repo/')).toBe('owner/repo'))
  test('https trailing slash with .git', () => expect(githubRepoSlug('https://github.com/owner/repo.git/')).toBe('owner/repo'))
  test('https userinfo before host', () => expect(githubRepoSlug('https://user@github.com/owner/repo.git')).toBe('owner/repo'))
  test('ssh:// without user', () => expect(githubRepoSlug('ssh://github.com/owner/repo')).toBe('owner/repo'))
  test('case-insensitive host', () => expect(githubRepoSlug('https://GITHUB.com/owner/repo')).toBe('owner/repo'))
  test('non-GitHub look-alike subdomain → null', () => expect(githubRepoSlug('https://github.com.evil.example/owner/repo')).toBeNull())
  test('non-GitHub look-alike suffix → null', () => expect(githubRepoSlug('https://notgithub.com/owner/repo')).toBeNull())
  test('non-GitHub look-alike scp → null', () => expect(githubRepoSlug('user@notgithub.com:owner/repo')).toBeNull())
  test('gitlab.com → null', () => expect(githubRepoSlug('https://gitlab.com/owner/repo')).toBeNull())
  test('fewer than two path segments → null', () => expect(githubRepoSlug('https://github.com/owner')).toBeNull())
  test('more than two path segments → null', () => expect(githubRepoSlug('https://github.com/owner/repo/sub')).toBeNull())
  test('empty string → null', () => expect(githubRepoSlug('')).toBeNull())
  test('//github.com embedded in another host path → null', () =>
    expect(githubRepoSlug('https://evil.example/x//github.com/owner/repo')).toBeNull())
  test('//github.com inside query string → null', () =>
    expect(githubRepoSlug('https://evil.example/?u=//github.com/owner/repo')).toBeNull())
  test('//github.com in path with .git → null', () =>
    expect(githubRepoSlug('https://evil.example/a//github.com/owner/repo.git')).toBeNull())
})

describe('changelogProblems', () => {
  test('a versioned section and an empty Unreleased pass', () => expect(changelogProblems(CL, '0.9.0')).toEqual([]))
  test('no Unreleased heading at all passes', () => expect(changelogProblems('## [1.0.0]\nnotes', '1.0.0')).toEqual([]))
  test('missing version section fails', () => {
    const p = changelogProblems(CL, '1.0.0')
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('## [1.0.0]')
  })
  test('notes left under Unreleased fail, even with the version section present', () => {
    const p = changelogProblems('## [Unreleased]\n- pending\n\n## [1.0.0]\nnotes', '1.0.0')
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('Unreleased')
  })
  test('notes only under Unreleased (the 0.13.1 slip) fails twice', () => {
    expect(changelogProblems('## [Unreleased]\n- pending\n\n## [0.13.0]\nold', '0.13.1')).toHaveLength(2)
  })
})

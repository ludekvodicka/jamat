import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ClaudeKnownAccounts } from './claudeKnownAccounts'

const login = (account: string, org: string) => ({ accountUuid: account, emailAddress: `${account}@example.test`,
  organizationUuid: org, organizationName: `${account}'s Organization`, userRateLimitTier: 'private' })
const known = (account: string, org: string) => ({ [account]: { emailAddress: `${account}@example.test`,
  organizations: { [org]: `${account}'s Organization` } } })

describe('ClaudeKnownAccounts', () => {
  let root: string
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'jamat-claude-known-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('teaches every home the logins of the others and keeps every other field and entry', () => {
    const main = join(root, 'main.json')
    const work = join(root, 'work.json')
    const pending = join(root, 'pending.json')
    writeFileSync(main, JSON.stringify({ projects: { '/a': { keep: true } }, oauthAccount: login('main', 'org-m'),
      knownAccounts: { ...known('main', 'org-m'), old: { emailAddress: 'old@example.test', organizations: {} } } }))
    writeFileSync(work, JSON.stringify({ oauthAccount: login('work', 'org-w'), knownAccounts: known('work', 'org-w') }))
    writeFileSync(pending, JSON.stringify({ private: 1 }))
    ClaudeKnownAccounts.sync([main, work, pending, join(root, 'absent.json')])
    const both = { ...known('main', 'org-m'), ...known('work', 'org-w') }
    expect(read(main)).toEqual({ projects: { '/a': { keep: true } }, oauthAccount: login('main', 'org-m'),
      knownAccounts: { ...both, old: { emailAddress: 'old@example.test', organizations: {} } } })
    expect(read(work)).toEqual({ oauthAccount: login('work', 'org-w'), knownAccounts: both })
    expect(read(pending)).toEqual({ private: 1, knownAccounts: both })
  })

  it('adds a missing organization without renaming a known one and leaves complete files unwritten', () => {
    const main = join(root, 'main.json')
    const work = join(root, 'work.json')
    writeFileSync(main, JSON.stringify({ oauthAccount: login('main', 'org-m'),
      knownAccounts: { main: { emailAddress: 'renamed@example.test', organizations: { 'org-m': 'Renamed', 'org-x': 'X' } },
        work: { emailAddress: 'work@example.test', organizations: { 'org-old': 'Old' } } } }))
    writeFileSync(work, JSON.stringify({ oauthAccount: login('work', 'org-w') }))
    ClaudeKnownAccounts.sync([main, work])
    expect(read(main).knownAccounts).toEqual({
      main: { emailAddress: 'renamed@example.test', organizations: { 'org-m': 'Renamed', 'org-x': 'X' } },
      work: { emailAddress: 'work@example.test', organizations: { 'org-old': 'Old', 'org-w': "work's Organization" } } })
    const written = statSync(main).mtimeMs
    const text = readFileSync(main, 'utf8')
    ClaudeKnownAccounts.sync([main, work])
    expect(readFileSync(main, 'utf8')).toBe(text)
    expect(statSync(main).mtimeMs).toBe(written)
  })

  it('skips a damaged or linked file and still updates the others', () => {
    const main = join(root, 'main.json')
    const broken = join(root, 'broken.json')
    const linked = join(root, 'linked.json')
    mkdirSync(join(root, 'directory.json'))
    writeFileSync(main, JSON.stringify({ oauthAccount: login('main', 'org-m') }))
    writeFileSync(broken, '{broken')
    const target = join(root, 'target.json')
    writeFileSync(target, JSON.stringify({ oauthAccount: login('link', 'org-l') }))
    symlinkSync(target, linked, 'file')
    ClaudeKnownAccounts.sync([main, broken, linked, join(root, 'directory.json')])
    expect(read(main).knownAccounts).toEqual(known('main', 'org-m'))
    expect(readFileSync(broken, 'utf8')).toBe('{broken')
    expect(read(target)).toEqual({ oauthAccount: login('link', 'org-l') })
  })
})

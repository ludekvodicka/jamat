import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ClaudeStatusLine } from './claudeStatusLine'

describe('lib-orchestrator/sessionManager/launch/claudeStatusLine', () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

  function world(name = 'jamat-v3-statusline-') {
    const root = mkdtempSync(join(tmpdir(), name))
    roots.push(root)
    const cwd = join(root, 'project')
    const home = join(root, 'home')
    mkdirSync(cwd)
    mkdirSync(home)
    const reports: string[] = []
    const relay = (platform: NodeJS.Platform, hasNode = true) =>
      new ClaudeStatusLine({
        directory: join(root, 'claude-statusline'),
        snapshots: join(root, 'claude-context'),
        identities: join(root, 'claude-identity'),
        claudeHome: home,
        tools: { node: () => hasNode ? { ok: true, command: process.execPath } : { ok: false, detail: 'no node here' } },
        report: (message) => reports.push(message),
        platform,
      })
    return { root, cwd, home, reports, relay }
  }

  function settingsOf(file: string | null): { statusLine: Record<string, unknown> } {
    if (file === null) throw new Error('no settings file')
    return JSON.parse(readFileSync(file, 'utf8'))
  }

  it('names the relay with forward-slash node command when paths need no quoting and writes what it runs', () => {
    const { root, cwd, relay } = world()
    const file = relay('win32').settingsFileFor(cwd)
    const expectedCommand = [
      process.execPath,
      join(root, 'claude-statusline', 'relay.cjs'),
      join(root, 'claude-context'),
      join(root, 'claude-identity'),
    ].map((value) => value.replaceAll('\\', '/')).join(' ')
    expect(settingsOf(file)).toEqual({ statusLine: { type: 'command', command: expectedCommand } })
    expect(readFileSync(join(root, 'claude-statusline', 'relay.cjs'), 'utf8')).toBe(ClaudeStatusLine.relaySourceConst)
  })

  // A person's own status line must look exactly as before: it gets the same input through a pipe
  // and keeps its other settings. The most specific file wins, as in Claude Code.
  it('pipes into the status line the person configured, keeping its settings', () => {
    const { cwd, home, relay } = world()
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/home.sh' } }))
    mkdirSync(join(cwd, '.claude'))
    writeFileSync(join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'node ./line.js', padding: 2 } }))
    const { statusLine } = settingsOf(relay('win32').settingsFileFor(cwd))
    expect(statusLine).toMatchObject({ type: 'command', padding: 2 })
    expect(statusLine['command']).toMatch(/\/claude-identity --pass \| node \.\/line\.js$/)
  })

  it('names one settings file per content, so a second launch reuses it', () => {
    const { cwd, home, relay } = world()
    const statusLine = relay('win32')
    const first = statusLine.settingsFileFor(cwd)
    expect(statusLine.settingsFileFor(cwd)).toBe(first)
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }))
    expect(statusLine.settingsFileFor(cwd)).not.toBe(first)
  })

  // Git Bash and PowerShell agree on no way of quoting a path, so a path that needs it is refused.
  it('refuses a relay path that would need quoting, and says so once', () => {
    const { cwd, reports, relay } = world('jamat v3 statusline ')
    const statusLine = relay('win32')
    expect(statusLine.settingsFileFor(cwd)).toBeNull()
    expect(statusLine.settingsFileFor(cwd)).toBeNull()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/needs quoting/)
  })

  it('answers null and reports once when there is no Node runtime', () => {
    const { cwd, reports, relay } = world()
    const statusLine = relay('win32', false)
    expect(statusLine.settingsFileFor(cwd)).toBeNull()
    expect(statusLine.settingsFileFor(cwd)).toBeNull()
    expect(reports).toEqual(['Claude status line relay not installed: no node here'])
  })

  // Claude Code 2.1.304 was started with --session-id and wrote its conversation under another id;
  // the relay is the one place that reports the id Claude really runs (UA1-J14-1).
  it('hands the relay the Jamat session and its launch generation, one settings file per session', () => {
    const { root, cwd, home, relay } = world()
    const statusLine = relay('win32')
    const file = statusLine.settingsFileFor(cwd, { sessionId: 'jamat-1', launchId: 'launch-1' })
    const direct = [
      process.execPath,
      join(root, 'claude-statusline', 'relay.cjs'),
      join(root, 'claude-context'),
      join(root, 'claude-identity'),
    ].map((value) => value.replaceAll('\\', '/')).join(' ')
    expect(settingsOf(file).statusLine['command']).toBe(`${direct} --session jamat-1 --launch launch-1`)
    expect(file).toBe(join(root, 'claude-statusline', 'settings-jamat-1.json'))
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }))
    expect(settingsOf(statusLine.settingsFileFor(cwd, { sessionId: 'jamat-1', launchId: 'launch-2' })).statusLine['command'])
      .toBe(`${direct} --session jamat-1 --launch launch-2 --pass | mine`)
  })

  it('refuses a session or launch id that is not one, and says so once', () => {
    const { cwd, reports, relay } = world()
    const statusLine = relay('win32')
    expect(statusLine.settingsFileFor(cwd, { sessionId: 'a b', launchId: 'l' })).toBeNull()
    expect(reports).toEqual(['Claude status line relay not installed: an identity that is not an id: "a b"'])
  })

  it('reads back only the receipt of the asked session and launch', async () => {
    const { root, reports, relay } = world()
    const statusLine = relay('win32')
    mkdirSync(join(root, 'claude-identity'))
    const receipt = { schemaVersion: 1, jamatSessionId: 'jamat-1', launchId: 'launch-1', nativeSessionId: '11126908-45f3-438e-b263-6138206cd005', sequence: 7 }
    writeFileSync(join(root, 'claude-identity', 'jamat-1.json'), JSON.stringify(receipt))
    expect(await statusLine.identity('jamat-1', 'launch-1')).toEqual({ nativeSessionId: receipt.nativeSessionId, sequence: 7 })
    expect(await statusLine.identity('jamat-1', 'launch-2')).toBeNull()
    expect(await statusLine.identity('jamat-2', 'launch-1')).toBeNull()
    expect(reports).toEqual([])
    writeFileSync(join(root, 'claude-identity', 'jamat-1.json'), JSON.stringify({ ...receipt, jamatSessionId: 'jamat-2' }))
    expect(await statusLine.identity('jamat-1', 'launch-1')).toBeNull()
    expect(await statusLine.identity('jamat-1', 'launch-1')).toBeNull()
    expect(reports).toHaveLength(1)
  })

  it('reads a settled receipt again only once its mtime or size moved', async () => {
    const { root, relay } = world()
    const statusLine = relay('win32')
    mkdirSync(join(root, 'claude-identity'))
    const file = join(root, 'claude-identity', 'jamat-1.json')
    const receipt = { schemaVersion: 1, jamatSessionId: 'jamat-1', launchId: 'launch-1', nativeSessionId: '11126908-45f3-438e-b263-6138206cd005', sequence: 7 }
    const settled = new Date(Date.now() - 60_000)
    writeFileSync(file, JSON.stringify(receipt))
    utimesSync(file, settled, settled)
    expect(await statusLine.identity('jamat-1', 'launch-1')).toEqual({ nativeSessionId: receipt.nativeSessionId, sequence: 7 })
    // Same size and the same mtime: only a stat, so the old answer stands.
    writeFileSync(file, JSON.stringify({ ...receipt, sequence: 8 }))
    utimesSync(file, settled, settled)
    expect(await statusLine.identity('jamat-1', 'launch-1')).toEqual({ nativeSessionId: receipt.nativeSessionId, sequence: 7 })
    const moved = new Date(settled.getTime() + 1_000)
    utimesSync(file, moved, moved)
    expect(await statusLine.identity('jamat-1', 'launch-1')).toEqual({ nativeSessionId: receipt.nativeSessionId, sequence: 8 })
  })

  it('writes an executable shell wrapper on POSIX and single-quotes its path', () => {
    const { root, cwd, relay } = world()
    const { statusLine } = settingsOf(relay('linux').settingsFileFor(cwd))
    expect(statusLine['command']).toBe(`'${join(root, 'claude-statusline', 'relay.sh')}'`)
    expect(readFileSync(join(root, 'claude-statusline', 'relay.sh'), 'utf8')).toMatch(/^#!\/bin\/sh\nexec '/)
  })

  it('invokes node directly on Windows when all paths need no quoting, and falls back to relay.cmd otherwise', () => {
    const { root, cwd, home, reports } = world('jamat-direct-')
    const safeRelay = new ClaudeStatusLine({
      directory: join(root, 'claude-statusline'),
      snapshots: join(root, 'claude-context'),
      identities: join(root, 'claude-identity'),
      claudeHome: home,
      tools: { node: () => ({ ok: true, command: 'C:\\node\\node.exe' }) },
      report: (message) => reports.push(message),
      platform: 'win32',
    })
    const safeFile = safeRelay.settingsFileFor(cwd)
    const safeCmd = String(settingsOf(safeFile).statusLine['command'])
    expect(safeCmd).toContain('C:/node/node.exe ')
    expect(safeCmd).toContain('/relay.cjs ')
    expect(safeCmd).not.toContain('relay.cmd')

    const quotedRelay = new ClaudeStatusLine({
      directory: join(root, 'claude-statusline'),
      snapshots: join(root, 'claude-context'),
      identities: join(root, 'claude-identity'),
      claudeHome: home,
      tools: { node: () => ({ ok: true, command: 'C:\\Program Files\\nodejs\\node.exe' }) },
      report: (message) => reports.push(message),
      platform: 'win32',
    })
    const quotedFile = quotedRelay.settingsFileFor(cwd)
    expect(String(settingsOf(quotedFile).statusLine['command'])).toMatch(/\/relay\.cmd$/)
  })
})

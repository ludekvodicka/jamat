import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CommandOutcome, CommandRunner } from '../../shared/commandInvoker.types'
import { SessionWaitsStore } from './sessionWaitsStore'
import { SvnRevWaitPoller } from './svnRevWaitPoller'

function infoXml(entries: { url: string; revision: number; commitRevision?: number }[]): string {
  const body = entries.map((entry) => `
    <entry kind="dir" path="node" revision="${entry.revision}">
      <url>${entry.url}</url>
      <relative-url>^/sub</relative-url>
      <repository><root>http://svn.local/svn/repo</root></repository>
      ${entry.commitRevision === undefined ? '' : `<commit revision="${entry.commitRevision}"><author>a</author></commit>`}
    </entry>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?><info>${body}</info>`
}

function okOutcome(stdout: string): CommandOutcome {
  return { code: 0, stdout, stderr: '', failure: null }
}

function failOutcome(stderr: string, code = 1): CommandOutcome {
  return { code, stdout: '', stderr, failure: null }
}

describe('SvnRevWaitPoller', () => {
  const dirs: string[] = []

  function tempStore(clock: { now: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-svn-poll-'))
    dirs.push(dir)
    return new SessionWaitsStore(join(dir, 'session-waits.json'), {
      now: () => clock.now,
      report: vi.fn(),
    })
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('resolves local WC path to remote URL and remote lastChangedRevision, rejecting non-WC paths', async () => {
    const clock = { now: 1_700_000_000_000 }
    const store = tempStore(clock)
    const run = vi.fn<CommandRunner['run']>(async (_cwd, args) => {
      const target = args[args.length - 1]!
      if (target === 'Q:/wc/Jamat')
        return okOutcome(infoXml([{ url: 'http://svn.local/svn/repo/Jamat', revision: 2765, commitRevision: 2765 }]))
      if (target === 'http://svn.local/svn/repo/Jamat')
        return okOutcome(infoXml([{ url: 'http://svn.local/svn/repo/Jamat', revision: 2771, commitRevision: 2770 }]))
      return failOutcome("svn: E155007: 'Q:/not-a-wc' is not a working copy")
    })
    const poller = new SvnRevWaitPoller({ store, svn: { run }, now: () => clock.now, report: vi.fn() })

    const resolved = await poller.resolveTarget('Q:/wc/Jamat')
    expect(resolved).toEqual({
      ok: true,
      url: 'http://svn.local/svn/repo/Jamat',
      lastChangedRevision: 2770,
      revision: 2771,
    })

    const bad = await poller.resolveTarget('Q:/not-a-wc')
    expect(bad.ok).toBe(false)
    if (bad.ok) throw new Error('expected error')
    expect(bad.detail).toContain('not a valid SVN working copy')
  })

  it('spawns zero svn processes when no svn-rev waits exist', async () => {
    const clock = { now: 1_700_000_000_000 }
    const store = tempStore(clock)
    const run = vi.fn<CommandRunner['run']>()
    const poller = new SvnRevWaitPoller({ store, svn: { run }, now: () => clock.now, report: vi.fn() })

    await poller.tick()
    expect(run).not.toHaveBeenCalled()
  })

  it('deduplicates remote URLs into one svn info call and ignores unrelated repo revision bumps', async () => {
    const clock = { now: 1_700_000_000_000 }
    const store = tempStore(clock)
    const url = 'http://svn.local/svn/repo/ProjectA'
    store.register({ sessionId: 's1', trigger: { kind: 'svn-rev', url, afterRevision: 2770 }, note: 's1 wake' })
    store.register({ sessionId: 's2', trigger: { kind: 'svn-rev', url, afterRevision: 2770 }, note: 's2 wake' })

    let headRev = 2775
    let subtreeRev = 2770
    const run = vi.fn<CommandRunner['run']>(async () => okOutcome(infoXml([{ url, revision: headRev, commitRevision: subtreeRev }])))
    const onFired = vi.fn()
    const poller = new SvnRevWaitPoller({ store, svn: { run }, now: () => clock.now, report: vi.fn(), onFired })

    // Repo revision moved to 2775, but subtree lastChangedRevision stayed at 2770 -> no wake
    await poller.tick()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]![1]).toEqual(['info', '--xml', '--non-interactive', '--', url])
    expect(store.pending()).toHaveLength(0)
    expect(onFired).not.toHaveBeenCalled()

    // Subtree moves to 2776 -> both sessions wake in one batched svn info call
    headRev = 2776
    subtreeRev = 2776
    await poller.tick()
    expect(run).toHaveBeenCalledTimes(2)
    expect(onFired).toHaveBeenCalledTimes(1)
    expect(store.pending()).toHaveLength(2)
    expect(store.pending()[0]!.text).toContain('reached r2776 (after r2770)')
    expect(store.list()).toHaveLength(0)
  })

  it('falls back per URL on batch error, marks permanent auth/not-found errors degraded, and stops hot-polling them', async () => {
    const clock = { now: 1_700_000_000_000 }
    const store = tempStore(clock)
    const goodUrl = 'http://svn.local/svn/repo/Good'
    const missingUrl = 'http://svn.local/svn/repo/Missing'
    store.register({ sessionId: 's1', trigger: { kind: 'svn-rev', url: goodUrl, afterRevision: 10 } })
    store.register({ sessionId: 's2', trigger: { kind: 'svn-rev', url: missingUrl, afterRevision: 10 } })

    const run = vi.fn<CommandRunner['run']>(async (_cwd, args) => {
      const sep = args.indexOf('--')
      const targets = args.slice(sep + 1)
      if (targets.length > 1) return failOutcome('svn: E200009: Could not display info for all targets')
      if (targets[0] === missingUrl) return failOutcome("svn: E170000: URL 'http://svn.local/svn/repo/Missing' doesn't exist")
      return okOutcome(infoXml([{ url: goodUrl, revision: 12, commitRevision: 12 }]))
    })

    const poller = new SvnRevWaitPoller({ store, svn: { run }, now: () => clock.now, report: vi.fn() })
    await poller.tick()

    // Good URL woke s1; Missing URL degraded s2
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.sessionId).toBe('s1')
    const remaining = store.list()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.sessionId).toBe('s2')
    expect(remaining[0]!.status).toBe('degraded')
    expect(remaining[0]!.lastError).toContain('E170000')

    // Next tick spawns zero svn processes because only degraded wait remains
    run.mockClear()
    await poller.tick()
    expect(run).not.toHaveBeenCalled()
  })
})

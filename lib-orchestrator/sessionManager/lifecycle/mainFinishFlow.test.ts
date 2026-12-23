import { describe, expect, it } from 'vitest'

import type { MainFinishChanges, MainFinishPort } from '../mainFinishPort.types'
import type { SessionRecordMainFinish } from '../records/sessionRecord.types'
import type { SessionInfo, SessionsOpResult } from '../sessionManagerApi.types'
import { MainFinishFlow, type MainFinishSessions } from './mainFinishFlow'

describe('lib-orchestrator/sessionManager/lifecycle/mainFinishFlow', () => {
  const changed: MainFinishChanges = { ok: true, vcs: 'svn', paths: ['app/a.ts', 'docs/b.md'] }
  const clean: MainFinishChanges = { ok: true, vcs: 'svn', paths: [] }

  /** One session `s1`, its record field, the clock, and every port call written down in order. */
  class World implements MainFinishSessions, MainFinishPort {
    info_: SessionInfo | null = { sessionId: 's1', kind: 'agent', life: 'live', activity: 'idle', agent: { agentId: 'claude' } } as SessionInfo
    finish: SessionRecordMainFinish | undefined = undefined
    reads: MainFinishChanges[] = [changed]
    refusal: string | null = null
    pending = false
    stopAnswer: SessionsOpResult = { ok: true, value: undefined }
    removeAnswer: SessionsOpResult = { ok: true, value: undefined }
    at = 1_000
    readonly calls: string[] = []

    info(): SessionInfo | null { return this.info_ }
    current(): SessionRecordMainFinish | undefined { return this.finish }
    committing(): readonly string[] { return this.finish?.phase === 'committing' ? ['s1'] : [] }
    async write(_sessionId: string, change: (current: SessionRecordMainFinish | undefined) => SessionRecordMainFinish | null): Promise<boolean> {
      const next = change(this.finish)
      if (next !== null) this.finish = next
      return true
    }
    async stop(): Promise<SessionsOpResult> {
      this.calls.push('stop')
      if (this.stopAnswer.ok && this.info_ !== null) this.info_ = { ...this.info_, life: 'ended' }
      return this.stopAnswer
    }
    async remove(): Promise<SessionsOpResult> {
      this.calls.push('remove')
      return this.removeAnswer
    }
    report(message: string): void { this.calls.push(`report:${message}`) }
    now(): number { return this.at }
    async changes(): Promise<MainFinishChanges> {
      this.calls.push('read')
      return this.reads.length > 1 ? this.reads.shift()! : this.reads[0]!
    }
    command(vcs: 'svn' | 'git'): string { return vcs === 'svn' ? '/commit-svn' : '/commit-git' }
    async deliver(_sessionId: string, text: string, input: 'typed' | 'paste'): Promise<string | null> {
      this.calls.push(input === 'typed' ? `deliver:${text}` : `paste:${text}`)
      return this.refusal
    }
    reviewPending(): boolean { return this.pending }
    activity(activity: SessionInfo['activity']): void { this.info_ = { ...this.info_!, activity } }
  }

  const flowOf = (world: World): MainFinishFlow => new MainFinishFlow(world, world)

  it('stops a session that is no main-copy agent without reading or removing anything', async () => {
    const world = new World()
    world.info_ = { ...world.info_!, kind: 'shell' }
    expect(await flowOf(world).press('s1')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.calls).toEqual(['stop'])
    expect(world.finish).toBeUndefined()

    const worktreeWorld = new World()
    worktreeWorld.info_ = {
      ...worktreeWorld.info_!,
      worktree: { worktreePath: 'Q:/wt', branch: 'jamat/x', baseCommit: 'r1', kind: 'git', choices: [], diff: null, baseMoved: false },
    }
    expect(await flowOf(worktreeWorld).press('s1')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(worktreeWorld.calls).toEqual(['stop'])
  })

  it('stops and closes a main-copy agent without changes of its own', async () => {
    const world = new World()
    world.reads = [clean]
    expect(await flowOf(world).press('s1')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.calls).toEqual(['read', 'stop', 'remove'])
  })

  it('keeps an agent with changes running and waits for the choice', async () => {
    const world = new World()
    expect(await flowOf(world).press('s1')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.calls).toEqual(['read'])
    expect(world.finish).toEqual({ startedAt: 1_000, phase: 'choosing', vcs: 'svn', paths: ['app/a.ts', 'docs/b.md'], more: 0 })
    // A second Finish only brings the waiting choice forward.
    expect(await flowOf(world).press('s1')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.calls).toEqual(['read'])
  })

  it('offers no commit when the changes cannot be read, and says why', async () => {
    const world = new World()
    world.reads = [{ ok: false, detail: 'svn status failed' }]
    await flowOf(world).press('s1')
    expect(world.finish).toMatchObject({ phase: 'choosing', vcs: null, paths: [], note: 'The changes of this session could not be read: svn status failed' })
    expect(await flowOf(world).press('s1', 'commit-close')).toMatchObject({ ok: false, code: 'invalid-spec' })
  })

  it('Commit & continue types the command and leaves the session running', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.at = 2_000
    expect(await flow.press('s1', 'commit-continue')).toEqual({ ok: true, value: { outcome: 'sent' } })
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'sent', command: '/commit-svn', sentAt: 2_000, endedAt: 2_000 })
  })

  it('Commit explicit types the command with the files of this session read now, also while a commit waits', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.reads = [{ ok: true, vcs: 'svn', paths: ['app/a.ts', 'docs/my file.md'], uncertain: ['other.ts'] }]
    world.at = 2_000
    expect(await flow.press('s1', 'commit-explicit')).toEqual({ ok: true, value: { outcome: 'committing' } })
    expect(world.calls).toEqual(['read', 'read', 'deliver:/commit-svn --files app/a.ts*docs/my file.md'])
    expect(world.finish).toMatchObject({ phase: 'committing', command: '/commit-svn --files (2 files)', sentAt: 2_000,
      paths: ['app/a.ts', 'docs/my file.md'], uncertainPaths: ['other.ts'] })
    world.finish = { ...world.finish!, workingSeen: true, note: 'The commit turn ended and 2 files of this session are still changed.' }
    world.at = 3_000
    expect(await flow.press('s1', 'commit-explicit')).toEqual({ ok: true, value: { outcome: 'committing' } })
    expect(world.finish).toMatchObject({ phase: 'committing', sentAt: 3_000 })
    expect(world.finish?.workingSeen).toBeUndefined()
    expect(world.finish?.note).toBeUndefined()
  })

  it('Commit explicit refuses without own files or a live agent, and keeps the reason when the command was not typed', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.reads = [{ ok: true, vcs: 'svn', paths: [], uncertain: ['other.ts'] }]
    expect(await flow.press('s1', 'commit-explicit')).toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringContaining('No file of this session') })
    world.reads = [changed]
    world.refusal = 'the composer holds a draft'
    expect(await flow.press('s1', 'commit-explicit')).toMatchObject({ ok: false, code: 'not-delivered' })
    expect(world.finish).toMatchObject({ phase: 'choosing', note: 'The commit command was not typed into the session: the composer holds a draft' })
    world.info_ = { ...world.info_!, life: 'ended' }
    expect(await flow.press('s1', 'commit-explicit')).toMatchObject({ ok: false, code: 'live-refused' })
  })

  it('gives Codex a slash command as its pasted skill selector', async () => {
    const world = new World()
    world.info_ = { ...world.info_!, agent: { agentId: 'codex' } } as SessionInfo
    const flow = flowOf(world)
    await flow.press('s1')
    expect(await flow.press('s1', 'commit-continue')).toEqual({ ok: true, value: { outcome: 'sent' } })
    expect(world.calls).toEqual(['read', 'paste:$commit-svn'])
    expect(world.finish).toMatchObject({ command: '$commit-svn' })
  })

  it('keeps asking, with the reason, when the command could not be typed', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.refusal = 'the composer holds a draft'
    expect(await flow.press('s1', 'commit-close')).toMatchObject({ ok: false, code: 'not-delivered' })
    expect(world.finish).toMatchObject({ phase: 'choosing', note: 'The commit command was not typed into the session: the composer holds a draft' })
  })

  it('Commit & close stops and removes the session once its turn ended, no review is open and nothing of it is left', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    expect(await flow.press('s1', 'commit-close')).toEqual({ ok: true, value: { outcome: 'committing' } })
    world.reads = [clean]
    world.activity('working')
    await flow.tick()
    expect(world.finish).toMatchObject({ phase: 'committing', workingSeen: true })
    world.activity('idle')
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst - 1
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn'])
    // The review the command opened is still with the person: nothing is read, nothing stops.
    world.at += 1
    world.pending = true
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn'])
    world.pending = false
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn', 'read', 'stop', 'remove'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed', sentAt: 1_000 })
    expect(world.finish?.workingSeen).toBeUndefined()
  })

  it('reports a row the Remove refused, after the commit and the stop were done', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [clean]
    world.removeAnswer = { ok: false, code: 'live-refused', detail: 'still running' }
    world.at += MainFinishFlow.unseenTurnMillisecondsConst
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn', 'read', 'stop', 'remove',
      'report:Session s1 committed its changes and stopped, but its row stays: still running'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed' })
  })

  it('asks again when the commit turn left changes of the session', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [{ ok: true, vcs: 'svn', paths: ['docs/b.md'] }]
    world.activity('working')
    await flow.tick()
    world.activity('idle')
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst
    await flow.tick()
    expect(world.calls).not.toContain('stop')
    expect(world.calls).not.toContain('remove')
    expect(world.finish).toEqual({ startedAt: 1_000, phase: 'choosing', vcs: 'svn', paths: ['docs/b.md'], more: 0,
      command: '/commit-svn', sentAt: 1_000, note: 'The commit turn ended and 1 file of this session is still changed. Commit again, or close the session.' })
  })

  it('counts a turn it never saw working once the command is long past', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [clean]
    world.at += MainFinishFlow.unseenTurnMillisecondsConst - 1
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst + 1
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn'])
    world.at += MainFinishFlow.settleMillisecondsConst
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn', 'read', 'stop', 'remove'])
  })

  it('Close session stops first, closes the Finish only once the stop was taken, then removes the row', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.stopAnswer = { ok: false, code: 'host-unreachable', detail: 'no Host' }
    expect(await flow.press('s1', 'close')).toMatchObject({ ok: false, code: 'host-unreachable' })
    expect(world.finish?.phase).toBe('choosing')
    world.stopAnswer = { ok: true, value: undefined }
    expect(await flow.press('s1', 'close')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed' })
    expect(world.finish?.sentAt).toBeUndefined()
    expect(world.calls).toEqual(['read', 'stop', 'stop', 'remove'])
  })

  it('Close session reports a row that could not be removed', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    world.removeAnswer = { ok: false, code: 'live-refused', detail: 'still running' }
    expect(await flow.press('s1', 'close')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.calls).toEqual(['read', 'stop', 'remove',
      'report:Session s1 closed without a commit and stopped, but its row stays: still running'])
  })

  it('Keep the session ends the watch without stopping anything', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    expect(await flow.press('s1', 'cancel')).toEqual({ ok: true, value: { outcome: 'cancelled' } })
    world.reads = [clean]
    world.at += 60_000
    await flow.tick()
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'cancelled' })
    expect(await flow.press('s1', 'cancel')).toMatchObject({ ok: false, code: 'invalid-spec' })
  })

  it('Check again stops and removes a session with nothing left, even while its agent still waits', async () => {
    const world = new World()
    const flow = flowOf(world)
    expect(await flow.press('s1', 'check')).toMatchObject({ ok: false, code: 'invalid-spec' })
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [clean]
    world.activity('working')
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn', 'read', 'stop', 'remove'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed' })
  })

  it('Check again while choosing stops and removes the session once nothing of it remains changed', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [{ ok: true, vcs: 'svn', paths: ['docs/b.md'] }]
    world.activity('working')
    await flow.tick()
    world.activity('idle')
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst
    await flow.tick()
    expect(world.finish?.phase).toBe('choosing')
    // Another session committed the shared file: Check again re-reads and closes the session.
    world.reads = [clean]
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.calls).toEqual(['read', 'deliver:/commit-svn', 'read', 'read', 'stop', 'remove'])
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed', sentAt: 1_000 })
  })

  it('Check again while choosing updates the file list, recovers from read errors and respects an open review', async () => {
    const world = new World()
    world.reads = [{ ok: false, detail: 'svn locked' }]
    const flow = flowOf(world)
    await flow.press('s1')
    expect(world.finish).toMatchObject({ phase: 'choosing', vcs: null, paths: [] })
    world.reads = [{ ok: true, vcs: 'svn', paths: ['docs/b.md'] }]
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.finish).toMatchObject({ phase: 'choosing', vcs: 'svn', paths: ['docs/b.md'],
      note: "1 file of this session is still changed. Commit through the session's agent, or close the session." })
    // A transient read failure keeps the known VCS/paths so Commit remains available.
    world.reads = [{ ok: false, detail: 'svn status failed' }]
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.finish).toMatchObject({ phase: 'choosing', vcs: 'svn', paths: ['docs/b.md'],
      note: 'The changes of this session could not be read: svn status failed' })
    // Nothing left, but an open commit review of this session keeps it open.
    world.reads = [clean]
    world.pending = true
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.calls).not.toContain('stop')
    expect(world.finish).toMatchObject({ phase: 'choosing', vcs: 'svn', paths: [],
      note: 'Nothing of this session is left to commit, but a commit review of it is still open. Close the review, then check again.' })
  })

  it('Check again keeps the session while a commit review of it is open', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [clean]
    world.pending = true
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'committing' } })
    expect(world.calls).not.toContain('stop')
    expect(world.finish).toMatchObject({ phase: 'committing',
      note: 'Nothing of this session is left to commit, but a commit review of it is still open. Close the review, then check again.' })
  })

  it('Check again keeps waiting on a working agent with changes left, and asks once the agent is idle', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [{ ok: true, vcs: 'svn', paths: ['docs/b.md'] }]
    world.activity('working')
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'committing' } })
    expect(world.finish).toMatchObject({ phase: 'committing', note: '1 file of this session is still changed; the agent still works on the commit.' })
    world.activity('idle')
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.finish).toMatchObject({ phase: 'choosing', paths: ['docs/b.md'],
      note: 'The commit turn ended and 1 file of this session is still changed. Commit again, or close the session.' })
    expect(world.calls).not.toContain('stop')
  })

  it('closes a commit whose session ended by itself', async () => {
    const world = new World()
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.info_ = { ...world.info_!, life: 'ended' }
    await flow.tick()
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'ended', note: 'The session ended before its commit was done.' })
    expect(world.calls).not.toContain('stop')
  })

  it('opens choosing with uncertain files named and lets the person close without committing when only uncertain changes remain', async () => {
    const world = new World()
    world.reads = [{ ok: true, vcs: 'svn', paths: [], uncertain: ['.aidocs/plans/foreign.md'] }]
    const flow = flowOf(world)
    expect(await flow.press('s1')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.finish).toEqual({
      startedAt: 1_000,
      phase: 'choosing',
      vcs: 'svn',
      paths: [],
      more: 0,
      uncertainPaths: ['.aidocs/plans/foreign.md'],
      uncertainMore: 0,
    })
    expect(await flow.press('s1', 'close')).toEqual({ ok: true, value: { outcome: 'stopped' } })
    expect(world.finish).toMatchObject({ phase: 'closed', result: 'closed' })
    expect(world.calls).toEqual(['read', 'stop', 'remove'])
  })

  it('returns to choosing with an uncertain-only note after Commit & close leaves only uncertain files, and clears them on Check again', async () => {
    const world = new World()
    world.reads = [{ ok: true, vcs: 'svn', paths: ['app/a.ts'], uncertain: ['script.ts'] }]
    const flow = flowOf(world)
    await flow.press('s1')
    await flow.press('s1', 'commit-close')
    world.reads = [{ ok: true, vcs: 'svn', paths: [], uncertain: ['script.ts'] }]
    world.activity('working')
    await flow.tick()
    world.activity('idle')
    await flow.tick()
    world.at += MainFinishFlow.settleMillisecondsConst
    await flow.tick()
    expect(world.finish).toEqual({
      startedAt: 1_000,
      phase: 'choosing',
      vcs: 'svn',
      paths: [],
      more: 0,
      uncertainPaths: ['script.ts'],
      uncertainMore: 0,
      command: '/commit-svn',
      sentAt: 1_000,
      note: 'The commit turn ended. No direct edits of this session remain; 1 file may belong to another session. Close without committing, or commit again.',
    })
    // Refreshing into confirmed-only drops stale uncertainPaths cleanly.
    world.reads = [{ ok: true, vcs: 'svn', paths: ['app/b.ts'], uncertain: [] }]
    expect(await flow.press('s1', 'check')).toEqual({ ok: true, value: { outcome: 'choose' } })
    expect(world.finish?.uncertainPaths).toBeUndefined()
    expect(world.finish?.paths).toEqual(['app/b.ts'])
  })
})

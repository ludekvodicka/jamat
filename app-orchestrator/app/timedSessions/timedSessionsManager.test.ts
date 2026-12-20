import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { HostPresence, SessionCreateSpec, SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { TimedSessionsSection } from '../../../lib-orchestrator/timedSessions/timedSessionsSection'
import { TimedSessionsStore } from '../../../lib-orchestrator/timedSessions/timedSessionsStore'
import type { TimedSessionDraft } from '../../../lib-orchestrator/timedSessions/timedSessionsApi.types'
import { TimedSessionsManager, type DescribedAgentCatalog } from './timedSessionsManager'

const catalogConst: DescribedAgentCatalog = {
  agents: [
    { agentId: 'claude', models: [{ id: 'opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'haiku', efforts: [] }] },
    { agentId: 'codex', models: [{ id: 'gpt-5.6-sol', efforts: ['low', 'medium', 'high', 'xhigh'] }] },
    { agentId: 'antigravity', models: [{ id: 'gemini-4-neon-high', efforts: ['low', 'medium', 'high'] }] },
  ],
}

function makeDraft(overrides: Partial<TimedSessionDraft> = {}): TimedSessionDraft {
  return {
    name: 'Morning MHC security scan',
    schedule: { kind: 'daily', hour: 7, minute: 30 },
    timezone: 'UTC',
    target: { mode: 'project', categoryId: 'ai', projectPath: 'D:/Work/Ai/SecurityAudits' },
    isolation: { mode: 'wc' },
    launch: {
      agentId: 'claude',
      model: 'opus',
      effort: 'high',
      account: { mode: 'default' },
      prompt: 'Run report for {project} on {date} ({weekday}) at {time}.',
      titleTemplate: 'Morning MHC scan {date}',
      color: 'teal',
      groupId: 'pinned',
      automationState: 'working',
      openTab: true,
    },
    policies: {
      onOverlap: 'skip',
      onMissed: { mode: 'catch-up', maxWindowMinutes: 720 },
    },
    ...overrides,
  }
}

describe('TimedSessionsManager', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  async function setup(initialNowIso = '2026-12-11T07:29:00.000Z') {
    const root = await mkdtemp(join(tmpdir(), 'jamat-timed-mgr-'))
    dirs.push(root)
    let currentNow = Date.parse(initialNowIso)
    const configStore = ConfigStore.load(join(root, 'config'), {
      snapshotsDirectory: join(root, 'snapshots'),
      report: () => undefined,
    })
    const store = new TimedSessionsStore({
      directory: join(root, 'timed'),
      report: () => undefined,
      now: () => currentNow,
    })
    const liveSessions: SessionInfo[] = []
    const createdSpecs: SessionCreateSpec[] = []
    const closedSessionIds: string[] = []
    const assignedGroups: { sessionId: string; groupId: string }[] = []
    const openedTabs: { sessionId: string; tabTitle: string }[] = []
    let nextSessionNum = 1
    let createShouldFail: string | null = null
    let createCode: 'invalid-spec' | 'host-unreachable' = 'invalid-spec'
    let closeShouldFail: string | null = null
    let recordedSessionId: string | undefined
    let presence: HostPresence = 'running'
    let reconciled = true
    const pickAccount = vi.fn(async () => 'acct-broker-1')
    const onChanged = vi.fn()
    const reports: string[] = []

    const manager = new TimedSessionsManager({
      configStore,
      store,
      sessions: {
        snapshot: (): SessionsSnapshot => ({
          revision: 1,
          reconciled,
          host: { presence, hostVersion: '1', hostInstanceId: 'h1', liveCount: liveSessions.length, lastStartError: null },
          categories: [],
          sessions: liveSessions,
          orphans: [],
        }),
        createSession: async (spec) => {
          createdSpecs.push(spec)
          if (createShouldFail !== null)
            return { ok: false, code: createCode, detail: createShouldFail, ...(recordedSessionId === undefined ? {} : { recordedSessionId }) }
          const sessionId = `sess-${nextSessionNum}`
          const tabTitle = `${100 + nextSessionNum} - ${spec.title ?? 'Session'}`
          nextSessionNum += 1
          liveSessions.push({
            sessionId,
            kind: 'agent',
            title: tabTitle,
            titleParts: { number: String(100 + nextSessionNum - 1), name: spec.title ?? 'Session' },
            tabTitle,
            directory: spec.directory,
            project: spec.directory.mode === 'project'
              ? { kind: 'project', categoryId: spec.directory.categoryId, projectName: 'SecurityAudits', projectPath: spec.directory.projectPath }
              : spec.directory.mode === 'adHoc'
                ? { kind: 'adHoc', path: spec.directory.path }
                : { kind: 'none' },
            life: 'live',
            activity: null,
            admits: [],
            createdAt: currentNow,
            timedSession: spec.timedSession,
            ...(spec.automationState === undefined ? {} : { automationState: spec.automationState }),
          } as unknown as SessionInfo)
          return { ok: true, value: { sessionId, tabTitle } }
        },
        closeSession: async (sessionId) => {
          closedSessionIds.push(sessionId)
          if (closeShouldFail !== null)
            return { ok: false, code: 'live-refused', detail: closeShouldFail }
          const index = liveSessions.findIndex((session) => session.sessionId === sessionId)
          if (index !== -1) liveSessions.splice(index, 1)
          return { ok: true, value: undefined }
        },
      },
      assignGroup: async (sessionId, groupId) => {
        assignedGroups.push({ sessionId, groupId })
        return { ok: true }
      },
      openTab: async (sessionId, tabTitle) => {
        openedTabs.push({ sessionId, tabTitle })
      },
      pickAccount,
      describeAgents: () => catalogConst,
      now: () => currentNow,
      onChanged,
      report: (m) => reports.push(m),
    })

    return {
      root,
      configStore,
      manager,
      store,
      liveSessions,
      createdSpecs,
      closedSessionIds,
      assignedGroups,
      openedTabs,
      pickAccount,
      onChanged,
      reports,
      setNow: (iso: string) => { currentNow = Date.parse(iso) },
      setCreateError: (message: string | null, code: typeof createCode = 'invalid-spec', recorded?: string) => {
        createShouldFail = message
        createCode = code
        recordedSessionId = recorded
      },
      setCloseError: (message: string | null) => { closeShouldFail = message },
      setHost: (next: HostPresence, listed = true) => { presence = next; reconciled = listed },
    }
  }

  it('creates, updates, deletes schedules and supports fromSessionId target inheritance', async () => {
    const env = await setup()
    env.liveSessions.push({
      sessionId: 'caller-1',
      kind: 'agent',
      title: '341 - design',
      titleParts: { number: '341', name: 'design' },
      tabTitle: '341 - design',
      project: { kind: 'project', categoryId: 'ai', projectName: 'SecurityAudits', projectPath: 'D:/Work/Ai/SecurityAudits' },
      life: 'live',
      activity: null,
      admits: [],
      createdAt: Date.parse('2026-12-11T07:00:00.000Z'),
    } as unknown as SessionInfo)

    const created = await env.manager.create({
      schedule: makeDraft({ target: undefined }),
      fromSessionId: 'caller-1',
    }, 'cli')
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.schedule.id).toBe('morning-mhc-security-scan')
    expect(created.value.schedule.enabled).toBe(true)
    expect(created.value.schedule.origin?.kind).toBe('cli')
    expect(created.value.schedule.origin?.sessionId).toBe('caller-1')
    expect(created.value.schedule.target).toEqual({
      mode: 'project',
      categoryId: 'ai',
      projectPath: 'D:/Work/Ai/SecurityAudits',
    })

    const updated = await env.manager.update({
      scheduleId: created.value.schedule.id,
      schedule: makeDraft({ name: 'Morning MHC scan updated' }),
    })
    expect(updated.ok).toBe(true)
    if (updated.ok) expect(updated.value.schedule.name).toBe('Morning MHC scan updated')

    const deleted = await env.manager.delete(created.value.schedule.id)
    expect(deleted).toEqual({ ok: true, value: { scheduleId: 'morning-mhc-security-scan', deleted: true } })
    expect((await env.manager.list()).schedules).toEqual([])
  })

  it('fires on scheduled tick with template substitution, group, tab, worktree deferSetupAgreement and AccountBroker auto', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick() // sets initial lastEvaluatedAt

    const created = await env.manager.create({
      schedule: makeDraft({
        isolation: { mode: 'wt', slugPrefix: 'mhc-scan' },
        launch: { ...makeDraft().launch, account: { mode: 'auto' } },
      }),
    })
    expect(created.ok).toBe(true)

    env.setNow('2026-12-11T07:30:10.000Z')
    await env.manager.tick()

    expect(env.pickAccount).toHaveBeenCalledTimes(1)
    expect(env.createdSpecs).toHaveLength(1)
    const spec = env.createdSpecs[0]!
    expect(spec.title).toBe('Morning MHC scan 2026-12-11')
    expect(spec.agent?.initialPrompt).toBe('Run report for SecurityAudits on 2026-12-11 (Fri) at 07:30.')
    expect(spec.agent?.accountId).toBe('acct-broker-1')
    expect(spec.deferSetupAgreement).toBe(true)
    expect(spec.worktree?.slug).toMatch(/^mhc-scan-12-11-[a-f0-9]{4}$/)
    expect(spec.timedSession?.scheduleId).toBe('morning-mhc-security-scan')
    expect(env.assignedGroups).toEqual([{ sessionId: 'sess-1', groupId: 'pinned' }])
    expect(env.openedTabs).toEqual([{ sessionId: 'sess-1', tabTitle: '101 - Morning MHC scan 2026-12-11' }])

    // Second tick in the same minute must not re-fire
    env.setNow('2026-12-11T07:30:30.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
  })

  it('honors onOverlap skip vs allow against live sessions of the same schedule', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()
    await env.manager.create({ schedule: makeDraft({ id: 'overlap-skip', policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } } }) })
    await env.manager.create({ schedule: makeDraft({ id: 'overlap-allow', name: 'Allow', policies: { onOverlap: 'allow', onMissed: { mode: 'skip' } } }) })

    // Day 1: both start
    env.setNow('2026-12-11T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(2)

    // Day 2: previous sessions are still live -> overlap-skip skips, overlap-allow launches a second session
    env.setNow('2026-12-12T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(3)
    const skipHist = await env.manager.history({ scheduleId: 'overlap-skip' })
    expect(skipHist.runs[0]?.status).toBe('skipped')
    expect(skipHist.runs[0]?.reason).toContain('still active')
  })

  it('closes completed sessions under onOverlap replace-completed and skips working, waiting, unlabelled or failed closes', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'replace-rule',
        name: 'Jenkins tickets',
        policies: { onOverlap: 'replace-completed', onMissed: { mode: 'skip' } },
      }),
    })

    // Day 1: starts first run (automationState: 'working')
    env.setNow('2026-12-11T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.liveSessions).toHaveLength(1)

    // Day 2: still working -> skipped, nothing closed
    env.setNow('2026-12-12T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.closedSessionIds).toEqual([])
    let hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('skipped')
    expect(hist.runs[0]?.reason).toContain('working')

    // Day 3: waiting -> skipped, nothing closed
    ;(env.liveSessions[0] as { automationState?: string }).automationState = 'waiting'
    env.setNow('2026-12-13T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.closedSessionIds).toEqual([])
    hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('skipped')
    expect(hist.runs[0]?.reason).toContain('waiting')

    // Day 4: no bot state -> skipped, nothing closed
    delete (env.liveSessions[0] as { automationState?: string }).automationState
    env.setNow('2026-12-14T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.closedSessionIds).toEqual([])
    hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('skipped')
    expect(hist.runs[0]?.reason).toContain('no bot state')

    // Day 5: one completed + one working -> checks every active session before closing any
    ;(env.liveSessions[0] as { automationState?: string }).automationState = 'completed'
    env.liveSessions.push({
      sessionId: 'sess-extra-working',
      tabTitle: '199 - Extra',
      life: 'live',
      automationState: 'working',
      timedSession: { scheduleId: 'replace-rule', runId: 'r-extra', scheduleName: 'Jenkins tickets' },
    } as unknown as SessionInfo)
    env.setNow('2026-12-15T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.closedSessionIds).toEqual([])
    hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('skipped')
    expect(hist.runs[0]?.reason).toContain('199 - Extra')

    // Day 6: both completed, but close fails -> skipped with refusal reason, new run does not start
    ;(env.liveSessions[1] as { automationState?: string }).automationState = 'completed'
    env.setCloseError('worktree has uncommitted changes')
    env.setNow('2026-12-16T07:30:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)
    expect(env.closedSessionIds).toEqual(['sess-1'])
    hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('skipped')
    expect(hist.runs[0]?.reason).toContain('worktree has uncommitted changes')

    // Day 7: both completed and close succeeds -> closes both and starts the new run
    env.setCloseError(null)
    env.closedSessionIds.length = 0
    env.setNow('2026-12-17T07:30:05.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual(['sess-1', 'sess-extra-working'])
    expect(env.createdSpecs).toHaveLength(2)
    expect(env.liveSessions.map((session) => session.sessionId)).toEqual(['sess-2'])
    hist = await env.manager.history({ scheduleId: 'replace-rule' })
    expect(hist.runs[0]?.status).toBe('started')
    expect(hist.runs[0]?.sessionId).toBe('sess-2')
  })

  it('coalesces multiple missed days into at most one catch-up run within maxWindowMinutes and skips outside window', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'catchup-12h',
        policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 720 } },
      }),
    })
    await env.manager.create({
      schedule: makeDraft({
        id: 'catchup-1h',
        name: 'Short window',
        policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 60 } },
      }),
    })

    // Wake up 3 days later at 09:30 (2h past 07:30): catchup-12h fires ONCE, catchup-1h skips
    env.setNow('2026-12-14T09:30:00.000Z')
    await env.manager.tick()

    expect(env.createdSpecs).toHaveLength(1)
    expect(env.createdSpecs[0]?.timedSession?.scheduleId).toBe('catchup-12h')
    const list = await env.manager.list()
    expect(list.lastCatchUpNotice?.runs).toHaveLength(1)
    expect(list.lastCatchUpNotice?.runs[0]?.trigger).toBe('catch-up')

    const shortHistory = await env.manager.history({ scheduleId: 'catchup-1h' })
    expect(shortHistory.runs[0]?.status).toBe('skipped')
    expect(shortHistory.runs[0]?.reason).toContain('outside 60m catch-up window')
  })

  it('auto-disables a once schedule after scheduled fire, supports manual runNow and global pausedAll', async () => {
    const env = await setup('2026-12-11T07:00:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'one-shot',
        schedule: { kind: 'once', runAt: '2026-12-11T08:00:00.000Z' },
      }),
    })

    // Manual Run now does NOT auto-disable the future once schedule
    const manual = await env.manager.runNow('one-shot')
    expect(manual.ok).toBe(true)
    if (manual.ok) expect(manual.value.run.trigger).toBe('manual')
    const afterManual = await env.manager.get({ scheduleId: 'one-shot' })
    expect(afterManual.ok && afterManual.value.schedule.enabled).toBe(true)

    // Clear live sessions so scheduled run is not skipped by overlap
    env.liveSessions.length = 0

    // Scheduled fire at 08:00 auto-disables
    env.setNow('2026-12-11T08:00:10.000Z')
    await env.manager.tick()
    const afterFire = await env.manager.get({ scheduleId: 'one-shot' })
    expect(afterFire.ok && afterFire.value.schedule.enabled).toBe(false)

    // Global pause suppresses firing
    await env.manager.create({ schedule: makeDraft({ id: 'daily-rule' }) })
    await env.manager.setEnabled({ pausedAll: true })
    env.setNow('2026-12-12T07:30:05.000Z')
    const beforeCount = env.createdSpecs.length
    await env.manager.tick()
    expect(env.createdSpecs.length).toBe(beforeCount)
  })

  it('holds a due run while the Host is down at start, launches it once after, and keeps it through a restart', async () => {
    const env = await setup('2026-12-11T06:00:00.000Z')
    await env.manager.tick()
    await env.manager.create({ schedule: makeDraft({ id: 'morning' }) })
    // Yesterday's session, named live until the Host is asked: no reason to skip today's run.
    env.liveSessions.push({ sessionId: 'old', tabTitle: 'old', life: 'live', timedSession: { scheduleId: 'morning' } } as unknown as SessionInfo)

    // The computer starts at 08:00, 30 minutes after the slot.
    env.setHost('unreachable', false)
    env.setNow('2026-12-11T08:00:00.000Z')
    await env.manager.tick()
    env.setHost('starting', false)
    env.setNow('2026-12-11T08:00:15.000Z')
    await env.manager.tick()
    env.setHost('running', false)
    await env.manager.tick()

    expect(env.createdSpecs).toEqual([])
    expect(env.pickAccount).not.toHaveBeenCalled()
    expect((await env.manager.history({})).runs).toEqual([])
    const held = (await env.manager.list()).schedules[0]!
    expect(held.waiting).toEqual({
      scheduledFor: '2026-12-11T07:30:00.000Z', since: '2026-12-11T08:00:00.000Z', reason: 'The Host has not listed its sessions yet',
    })
    expect(env.reports).toEqual(['Timed session morning waits to launch and is retried: The Host cannot be reached'])
    // What a restarted Jamat reads: the slot is still ahead of the mark.
    expect(env.store.currentState().lastEvaluatedAt).toBe('2026-12-11T06:00:00.000Z')

    env.liveSessions.length = 0
    env.setHost('running')
    env.setNow('2026-12-11T08:00:30.000Z')
    await env.manager.tick()
    await env.manager.tick()

    expect(env.createdSpecs).toHaveLength(1)
    const list = await env.manager.list()
    expect(list.schedules[0]?.waiting).toBeNull()
    expect(list.schedules[0]?.lastRun).toMatchObject({ status: 'started', trigger: 'catch-up', scheduledFor: '2026-12-11T07:30:00.000Z' })
  })

  it('does not repeat a launched slot while another schedule still waits', async () => {
    const env = await setup('2026-12-11T07:00:30.000Z')
    await env.manager.tick()
    const everyMinute = { schedule: { kind: 'interval' as const, everyMinutes: 1 }, policies: { onOverlap: 'allow' as const, onMissed: { mode: 'catch-up' as const, maxWindowMinutes: 60 } } }
    await env.manager.create({ schedule: makeDraft({ id: 'a-runs', ...everyMinute }) })
    env.setNow('2026-12-11T07:05:05.000Z')
    await env.manager.tick()
    expect(env.createdSpecs).toHaveLength(1)

    await env.manager.create({ schedule: makeDraft({ id: 'b-waits', ...everyMinute }) })
    env.setNow('2026-12-11T07:08:05.000Z')
    env.setCreateError('The Host cannot be reached', 'host-unreachable')
    await env.manager.tick()
    expect((await env.manager.list()).schedules.map((view) => view.waiting?.reason)).toEqual(['The Host cannot be reached', 'The Host cannot be reached'])
    env.setCreateError(null)
    await env.manager.tick()
    await env.manager.tick()

    const started = (await env.manager.history({})).runs.filter((run) => run.status === 'started')
    expect(started.map((run) => `${run.scheduleId} ${run.scheduledFor}`).sort()).toEqual([
      'a-runs 2026-12-11T07:05:00.000Z', 'a-runs 2026-12-11T07:08:00.000Z', 'b-waits 2026-12-11T07:08:00.000Z',
    ])
    expect((await env.manager.history({})).runs).toHaveLength(3)
  })

  it('ends the wait by the missed policy', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()
    await env.manager.create({ schedule: makeDraft({ id: 'skip', policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } } }) })
    await env.manager.create({ schedule: makeDraft({ id: 'window', policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 60 } } }) })
    env.setHost('unreachable')
    env.setNow('2026-12-11T07:30:10.000Z')
    await env.manager.tick()
    env.setNow('2026-12-11T08:40:00.000Z')
    await env.manager.tick()

    const runs = (await env.manager.history({})).runs
    expect(Object.fromEntries(runs.map((run) => [run.scheduleId, run.reason]))).toEqual({
      skip: 'Missed while the Host could not be reached (policy: skip)', window: 'Missed outside 60m catch-up window',
    })
    expect(env.store.currentState().lastEvaluatedAt).toBe('2026-12-11T08:40:00.000Z')
  })

  it('counts a session the Host has not started yet as launched, because Jamat replays it', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()
    await env.manager.create({ schedule: makeDraft({ id: 'recorded' }) })
    env.setCreateError('The Host went away', 'host-unreachable', 'sess-recorded')
    env.setNow('2026-12-11T07:30:10.000Z')
    await env.manager.tick()
    await env.manager.tick()

    expect(env.createdSpecs).toHaveLength(1)
    expect(env.assignedGroups).toEqual([{ sessionId: 'sess-recorded', groupId: 'pinned' }])
    expect((await env.manager.history({})).runs).toMatchObject([{ status: 'started', sessionId: 'sess-recorded', reason: 'The Host went away' }])
  })

  it('puts a run without a group into Scheduled sessions and leaves an explicit None alone', async () => {
    const env = await setup()
    const { groupId: _group, ...launch } = makeDraft().launch
    await env.manager.create({ schedule: makeDraft({ id: 'no-group', launch }) })
    await env.manager.create({ schedule: makeDraft({ id: 'none', launch: { ...launch, groupId: 'none' } }) })
    await env.manager.runNow('no-group')
    await env.manager.runNow('none')

    expect(env.assignedGroups).toEqual([{ sessionId: 'sess-1', groupId: 'scheduled-sessions' }])
  })

  it('records failed runs when launch fails or model is invalid without crashing scheduler', async () => {
    const env = await setup('2026-12-11T07:29:00.000Z')
    await env.manager.tick()

    const badModel = await env.manager.create({
      schedule: makeDraft({ launch: { ...makeDraft().launch, agentId: 'codex', model: 'gpt-5.2' } }),
    })
    expect(badModel.ok).toBe(false)
    if (!badModel.ok) expect(badModel.code).toBe('invalid-agent')

    await env.manager.create({ schedule: makeDraft({ id: 'fail-launch' }) })
    env.setCreateError('Project folder missing')
    const run = await env.manager.runNow('fail-launch')
    expect(run.ok).toBe(false)
    if (!run.ok) {
      expect(run.code).toBe('launch-failed')
      expect(run.detail).toBe('Project folder missing')
    }
    const hist = await env.manager.history({ scheduleId: 'fail-launch' })
    expect(hist.runs[0]?.status).toBe('failed')
    expect(hist.runs[0]?.reason).toBe('Project folder missing')
  })

  it('appends auto-close instructions only when autoClose is true, without storing them in the schedule or exceeding prompt limit', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    await env.manager.create({
      schedule: makeDraft({
        id: 'without-flag',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: false },
      }),
    })
    await env.manager.create({
      schedule: makeDraft({
        id: 'with-flag',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })
    const maxBody = 'X'.repeat(TimedSessionsSection.maxPromptCharactersConst)
    await env.manager.create({
      schedule: makeDraft({
        id: 'with-max-prompt',
        launch: { ...makeDraft().launch, prompt: maxBody },
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })

    // Stored schedules omit autoClose when false/absent and never store the appended paragraph.
    const withoutView = await env.manager.get({ scheduleId: 'without-flag' })
    expect(withoutView.ok).toBe(true)
    if (withoutView.ok) expect('autoClose' in withoutView.value.schedule.policies).toBe(false)

    const withView = await env.manager.get({ scheduleId: 'with-flag' })
    expect(withView.ok).toBe(true)
    if (withView.ok) {
      expect(withView.value.schedule.policies.autoClose).toBe(true)
      expect(withView.value.schedule.launch.prompt).not.toContain('timed-sessions close --self')
    }

    await env.manager.runNow('without-flag')
    await env.manager.runNow('with-flag')
    await env.manager.runNow('with-max-prompt')

    expect(env.createdSpecs[0]?.agent?.initialPrompt)
      .toBe('Run report for SecurityAudits on 2026-12-14 (Mon) at 07:30.')
    expect(env.createdSpecs[1]?.agent?.initialPrompt)
      .toBe(`Run report for SecurityAudits on 2026-12-14 (Mon) at 07:30.\n\n${TimedSessionsManager.autoClosePromptConst}`)
    expect(env.createdSpecs[1]?.agent?.initialPrompt).toContain('completed')
    expect(env.createdSpecs[1]?.agent?.initialPrompt).toContain('timed-sessions close --self')
    expect(env.createdSpecs[1]?.agent?.initialPrompt).toContain('appjamat-v3')

    const maxLaunched = env.createdSpecs[2]?.agent?.initialPrompt ?? ''
    expect(maxLaunched.length).toBeLessThanOrEqual(TimedSessionsSection.maxPromptCharactersConst)
    expect(maxLaunched.endsWith(TimedSessionsManager.autoClosePromptConst)).toBe(true)
  })

  it('refuses requestClose for unknown, non-scheduled, deleted-schedule, flag-off, and non-completed sessions', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    // Unknown session
    expect(env.manager.requestClose('no-such-session')).toMatchObject({ ok: false, code: 'not-found' })

    // Manual session (no timedSession facet)
    env.liveSessions.push({
      sessionId: 'manual-1',
      kind: 'agent',
      title: '1 - manual',
      titleParts: { number: '1', name: 'manual' },
      tabTitle: '1 - manual',
      project: { kind: 'none' },
      life: 'live',
      activity: 'idle',
      automationState: 'completed',
      admits: [],
      createdAt: Date.now(),
    } as unknown as SessionInfo)
    expect(env.manager.requestClose('manual-1')).toMatchObject({ ok: false, code: 'not-allowed' })

    // Schedule without autoClose
    await env.manager.create({
      schedule: makeDraft({ id: 'no-auto', policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } } }),
    })
    await env.manager.runNow('no-auto')
    const noAutoSession = env.liveSessions.find((s) => s.timedSession?.scheduleId === 'no-auto')!
    noAutoSession.automationState = 'completed'
    expect(env.manager.requestClose(noAutoSession.sessionId)).toMatchObject({ ok: false, code: 'not-allowed' })

    // Schedule with autoClose, but bot state is not completed
    await env.manager.create({
      schedule: makeDraft({ id: 'with-auto', policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true } }),
    })
    await env.manager.runNow('with-auto')
    const autoSession = env.liveSessions.find((s) => s.timedSession?.scheduleId === 'with-auto')!
    expect(env.manager.requestClose(autoSession.sessionId)).toMatchObject({ ok: false, code: 'conflict' })
    autoSession.automationState = 'waiting'
    expect(env.manager.requestClose(autoSession.sessionId)).toMatchObject({ ok: false, code: 'conflict' })
    autoSession.automationState = undefined
    expect(env.manager.requestClose(autoSession.sessionId)).toMatchObject({ ok: false, code: 'conflict' })

    // Deleted schedule
    autoSession.automationState = 'completed'
    await env.manager.delete('with-auto')
    expect(env.manager.requestClose(autoSession.sessionId)).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('closes only when requested, idle, completed and flag enabled; records trace in history without touching state.json', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'jenkins-tickets',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })
    await env.manager.runNow('jenkins-tickets')
    const session = env.liveSessions[0]!
    session.automationState = 'completed'
    session.activity = 'idle'
    session.note = 'All Jenkins jobs green; nothing needs a person.'

    // Never close a session that did not ask.
    env.setNow('2026-12-14T07:31:00.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([])

    // Ask while still working: stays open until idle.
    session.activity = 'working'
    const queued = env.manager.requestClose(session.sessionId)
    expect(queued).toEqual({
      ok: true,
      value: {
        sessionId: session.sessionId,
        scheduleId: 'jenkins-tickets',
        runId: session.timedSession!.runId,
        queued: true,
      },
    })
    env.setNow('2026-12-14T07:31:15.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([])

    // Now becomes idle while still completed: closes and writes trace.
    session.activity = 'idle'
    env.setNow('2026-12-14T07:31:30.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([session.sessionId])

    const history = await env.manager.history({ scheduleId: 'jenkins-tickets' })
    expect(history.runs).toHaveLength(1)
    expect(history.runs[0]?.autoClosed).toEqual({
      at: '2026-12-14T07:31:30.000Z',
      note: 'All Jenkins jobs green; nothing needs a person.',
    })

    // state.json must not carry autoClosed.
    const diskState = JSON.parse(await readFile(join(env.root, 'timed', 'state.json'), 'utf8')) as {
      schedules: Record<string, { lastRun: Record<string, unknown> }>
    }
    expect('autoClosed' in diskState.schedules['jenkins-tickets']!.lastRun).toBe(false)
  })

  it('drops the auto-close wish when bot state changes or autoClose flag is turned off meanwhile', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'drop-state',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })
    await env.manager.runNow('drop-state')
    const s1 = env.liveSessions[0]!
    s1.automationState = 'completed'
    s1.activity = 'working'
    expect(env.manager.requestClose(s1.sessionId).ok).toBe(true)

    // Bot state leaves completed before idle -> wish dropped.
    s1.automationState = 'working'
    env.setNow('2026-12-14T07:31:00.000Z')
    await env.manager.tick()
    // Returning to completed + idle later does NOT close without a fresh request.
    s1.automationState = 'completed'
    s1.activity = 'idle'
    env.setNow('2026-12-14T07:31:15.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([])

    // Now test turning off autoClose flag meanwhile.
    s1.activity = 'working'
    expect(env.manager.requestClose(s1.sessionId).ok).toBe(true)
    await env.manager.update({
      scheduleId: 'drop-state',
      schedule: makeDraft({ policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } } }),
    })
    s1.activity = 'idle'
    env.setNow('2026-12-14T07:31:30.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([])

    // Turning autoClose back on does NOT revive the dropped wish.
    await env.manager.update({
      scheduleId: 'drop-state',
      schedule: makeDraft({ policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true } }),
    })
    env.setNow('2026-12-14T07:31:45.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([])
  })

  it('reports a refused auto-close once, leaves the session open, and does not retry forever', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    await env.manager.tick()
    await env.manager.create({
      schedule: makeDraft({
        id: 'dirty-wt',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })
    await env.manager.runNow('dirty-wt')
    const session = env.liveSessions[0]!
    session.automationState = 'completed'
    session.activity = 'idle'
    expect(env.manager.requestClose(session.sessionId).ok).toBe(true)

    env.setCloseError('Worktree has uncommitted changes')
    env.setNow('2026-12-14T07:31:00.000Z')
    await env.manager.tick()
    env.setNow('2026-12-14T07:31:15.000Z')
    await env.manager.tick()

    expect(env.closedSessionIds).toEqual([session.sessionId])
    expect(env.liveSessions).toHaveLength(1)
    expect(env.reports).toHaveLength(1)
    expect(env.reports[0]).toContain('Worktree has uncommitted changes')
    const history = await env.manager.history({ scheduleId: 'dirty-wt' })
    expect(history.runs[0]?.autoClosed).toBeUndefined()
  })

  it('processes auto-close while pausedAll is on and on evaluateTick early returns, and drops wishes across restart', async () => {
    const env = await setup('2026-12-14T07:30:00.000Z')
    await env.manager.create({
      schedule: makeDraft({
        id: 'early-and-paused',
        policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
      }),
    })

    // 1. Initial tick early return (lastEvaluatedAt === null)
    await env.manager.runNow('early-and-paused')
    const s1 = env.liveSessions[0]!
    s1.automationState = 'completed'
    s1.activity = 'idle'
    expect(env.manager.requestClose(s1.sessionId).ok).toBe(true)
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([s1.sessionId])

    // 2. Early return when nowMs <= lastEvalMs (same timestamp)
    await env.manager.runNow('early-and-paused')
    const s2 = env.liveSessions[0]!
    s2.automationState = 'completed'
    s2.activity = 'idle'
    expect(env.manager.requestClose(s2.sessionId).ok).toBe(true)
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([s1.sessionId, s2.sessionId])

    // 3. While pausedAll is on
    await env.manager.setEnabled({ pausedAll: true })
    await env.manager.runNow('early-and-paused')
    const s3 = env.liveSessions[0]!
    s3.automationState = 'completed'
    s3.activity = 'idle'
    expect(env.manager.requestClose(s3.sessionId).ok).toBe(true)
    env.setNow('2026-12-14T07:31:00.000Z')
    await env.manager.tick()
    expect(env.closedSessionIds).toEqual([s1.sessionId, s2.sessionId, s3.sessionId])

    // 4. Restart: a fresh manager instance has no in-memory wish, so the session stays open.
    await env.manager.runNow('early-and-paused')
    const s4 = env.liveSessions[0]!
    s4.automationState = 'completed'
    s4.activity = 'working'
    expect(env.manager.requestClose(s4.sessionId).ok).toBe(true)

    const restartedClosed: string[] = []
    const restarted = new TimedSessionsManager({
      configStore: env.configStore,
      store: env.store,
      sessions: {
        snapshot: () => ({
          revision: 1,
          reconciled: true,
          host: { presence: 'running', hostVersion: '1', hostInstanceId: 'h1', liveCount: 1, lastStartError: null },
          categories: [],
          sessions: [{ ...s4, activity: 'idle' }],
          orphans: [],
        }),
        createSession: async () => ({ ok: false, code: 'invalid-spec', detail: 'unused' }),
        closeSession: async (id) => { restartedClosed.push(id); return { ok: true, value: undefined } },
      },
      now: () => Date.parse('2026-12-14T07:32:00.000Z'),
      onChanged: () => undefined,
      report: () => undefined,
    })
    await restarted.tick()
    expect(restartedClosed).toEqual([])
  })
})

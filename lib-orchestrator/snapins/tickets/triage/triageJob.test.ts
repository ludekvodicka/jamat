import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SvnResult } from '../../../svn/svn.types'
import type { SnapinSection } from '../../snapinsApi.types'
import type { SnapinContext } from '../../shared/snapinContract'
import { OverviewSections } from '../overviewSections'
import { TicketsSettingsSchema, type TicketsSettings } from '../ticketsSettings'
import { TicketsSnapin } from '../ticketsSnapin'
import { TicketsTestFixtures } from '../ticketsTestFixtures'
import { TicketsStore } from '../ticketsStore'
import type { TicketTracker, TrackerKind, TrackerListing, TrackerResult, TrackerTicket } from '../trackers/ticketTracker.types'
import { TrackerRegistry } from '../trackers/trackerRegistry'
import { TriageJob, type TriageBindingContext } from './triageJob'
import type { TriageRunAnswer, TriageRunner, TriageRunRequest } from './triageRunner'

const svnRoot = 'http://svn.test/svn/applications'

function ticket(number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket {
  return {
    ref: { tracker: 'fake-1', project: 'o/jamat', ticket: String(number) },
    displayRef: `o/jamat#${number}`,
    url: `https://tracker.test/o/jamat/${number}`,
    number,
    title: `Ticket ${number}`,
    state: 'open',
    priority: 'normal',
    type: 'feat',
    labels: [],
    waiting: null,
    stage: null,
    blockedBy: [],
    assignee: null,
    authorId: null,
    createdAt: 100,
    updatedAt: 200,
    body: `Body ${number}`,
    comments: [],
    ...extra,
  }
}

describe('TriageJob and TicketsSnapin triage integration', () => {
  let directory: string
  let now: number
  const report = vi.fn()

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'triage-job-'))
    now = 1_000_000
    report.mockClear()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })

  function bindingOf(tickets: TrackerTicket[]): TriageBindingContext {
    const tracker: TicketTracker = {
      whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
      list: async () => ({ ok: true, value: { projects: [] } }),
      read: async (refs) => ({ ok: true, value: refs.map((ref) => tickets.find((t) => t.ref.ticket === ref.ticket)!) }),
      setStage: async () => ({ ok: true, value: { label: '' } }),
      upsertMarkedComment: async () => ({ ok: true, value: undefined }),
      assign: async () => ({ ok: true, value: undefined }),
      close: async () => ({ ok: true, value: { alreadyClosed: false } }),
      labelUsage: async () => ({ ok: true, value: [] }),
      relabel: async () => ({ ok: true, value: undefined }),
    }
    return {
      scope: OverviewSections.projectScope('fake-1', 'o/jamat'),
      trackerId: 'fake-1',
      projectKey: 'o/jamat',
      projectPath: '/catalog/Jamat',
      tracker,
      defaultMode: { mode: 'wt', rule: 'SVN working copy' },
      lockedGroups: [],
      lockedTicketKeys: new Set(),
    }
  }

  it('stores a valid proposal with fingerprints, retries once on duplicate placement, and keeps raw output on second schema failure', async () => {
    const store = new TicketsStore(directory, { report })
    const t1 = ticket(1)
    const t2 = ticket(2, { waiting: 'user' })
    const requests: TriageRunRequest[] = []
    const answers: TriageRunAnswer[] = [
      {
        kind: 'ok',
        value: {
          groups: [{ id: 'g1', title: 'Bad dup', tickets: ['1'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'dup' }],
          notReady: [{ ticket: '1', reason: 'dup' }, { ticket: '2', reason: 'wait' }],
        },
        raw: '{"bad":"first"}',
      },
      {
        kind: 'ok',
        value: {
          groups: [{ id: 'g1', title: 'Fixed', tickets: ['1'], level: 'plan', after: [], modeHint: 'wt', modeReason: 'isolated', reason: 'ok' }],
          notReady: [{ ticket: '2', reason: 'waiting on user' }],
        },
        raw: '{"good":"second"}',
      },
    ]
    const runner: TriageRunner = {
      run: async (request) => { requests.push(request); return answers.shift()! },
    }
    const job = new TriageJob({ runner, store, readDocs: async () => ({ claudeMd: '# Jamat', readmeMd: null }), report })
    const ctx = { now: () => now, changed: vi.fn() }
    const binding = bindingOf([t1, t2])

    expect(await job.start(binding, { tickets: [t1.ref, t2.ref], profile: 'claude', model: null }, ctx)).toEqual({ kind: 'done' })
    await job.whenIdle(binding.scope)

    expect(requests).toHaveLength(2)
    expect(requests[1]!.prompt).toContain('Ticket 1 is placed more than once')
    const read = await store.read()
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.document.runs[0]).toMatchObject({ state: 'done', profile: 'claude', ticketCount: 2 })
    expect(read.document.proposals[0]).toMatchObject({
      binding: binding.scope,
      inputCount: 2,
      groups: [{ id: 'g1', title: 'Fixed', level: 'plan', mode: 'wt' }],
      notReady: [{ ticket: { number: 2 }, reason: 'waiting on user' }],
    })
    expect(Object.keys(read.document.proposals[0]!.fingerprints).sort()).toEqual(['1', '2'])

    // Second failure keeps raw output and the exact error text.
    const badAnswer: TriageRunAnswer = {
      kind: 'ok',
      value: { groups: [{ id: 'g1', title: 'Dup', tickets: ['1'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: '' }], notReady: [{ ticket: '1', reason: '' }] },
      raw: '{"raw":"second-invalid"}',
    }
    answers.push(badAnswer, badAnswer)
    expect(await job.start(binding, { tickets: [t1.ref, t2.ref], profile: 'codex', model: 'gpt-5.4' }, ctx)).toEqual({ kind: 'done' })
    await job.whenIdle(binding.scope)
    const failed = await store.read()
    expect(failed.ok && failed.document.runs[0]).toMatchObject({
      state: 'failed',
      error: 'The answer did not match the schema, also after one retry.',
      rawOutput: '{"raw":"second-invalid"}',
    })
  })

  it('refuses 0 or 41 tickets and refuses a second concurrent run on the same project', async () => {
    const store = new TicketsStore(directory, { report })
    const all41 = Array.from({ length: 41 }, (_, index) => ticket(index + 1))
    let release!: () => void
    let markEntered!: () => void
    const runnerEntered = new Promise<void>((resolve) => { markEntered = resolve })
    const runner: TriageRunner = {
      run: () => new Promise<TriageRunAnswer>((resolve) => {
        release = () => resolve({ kind: 'cancelled' })
        markEntered()
      }),
    }
    const job = new TriageJob({ runner, store, readDocs: async () => ({ claudeMd: null, readmeMd: null }), report })
    const ctx = { now: () => now, changed: vi.fn() }
    const binding = bindingOf(all41)

    expect(await job.start(binding, { tickets: [], profile: 'claude', model: null }, ctx))
      .toEqual({ kind: 'refused', code: 'invalid-value', detail: 'select 1 to 40 tickets per run' })
    expect(await job.start(binding, { tickets: all41.map((t) => t.ref), profile: 'claude', model: null }, ctx))
      .toEqual({ kind: 'refused', code: 'invalid-value', detail: 'select 1 to 40 tickets per run' })

    expect(await job.start(binding, { tickets: [all41[0]!.ref], profile: 'claude', model: null }, ctx)).toEqual({ kind: 'done' })
    expect(await job.start(binding, { tickets: [all41[0]!.ref], profile: 'claude', model: null }, ctx))
      .toEqual({ kind: 'refused', code: 'refused', detail: 'a triage of this project is running' })
    await runnerEntered
    release()
    await job.whenIdle()
  })

  it('aborts on Cancel without storing a proposal, fails at the 10-minute deadline, and reads a stored running run as interrupted on restart', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const store = new TicketsStore(directory, { report })
    const t1 = ticket(1)
    const runner: TriageRunner = {
      run: (request) => new Promise<TriageRunAnswer>((resolve) => {
        request.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      }),
    }
    const job = new TriageJob({ runner, store, readDocs: async () => ({ claudeMd: null, readmeMd: null }), report })
    const ctx = { now: () => Date.now(), changed: vi.fn() }
    const binding = bindingOf([t1])

    // 1. Cancel stores no proposal.
    expect(await job.start(binding, { tickets: [t1.ref], profile: 'claude', model: null }, ctx)).toEqual({ kind: 'done' })
    expect(job.cancel(binding.scope)).toEqual({ kind: 'done' })
    await job.whenIdle(binding.scope)
    const afterCancel = await store.read()
    expect(afterCancel.ok && afterCancel.document.runs[0]?.state).toBe('cancelled')
    expect(afterCancel.ok && afterCancel.document.proposals).toEqual([])

    // 2. Deadline ends failed with the exact deadline text.
    expect(await job.start(binding, { tickets: [t1.ref], profile: 'claude', model: null }, ctx)).toEqual({ kind: 'done' })
    await vi.advanceTimersByTimeAsync(TriageJob.deadlineMsConst)
    await job.whenIdle(binding.scope)
    const afterDeadline = await store.read()
    expect(afterDeadline.ok && afterDeadline.document.runs[0]).toMatchObject({
      state: 'failed',
      error: 'Triage stopped at its 10-minute deadline.',
    })

    // 3. Stored `running` run reads `interrupted` after a restart (fresh store instance).
    await store.update((doc) => ({
      ...doc,
      runs: [{
        id: 'r-stale', binding: binding.scope, tracker: 'fake-1', project: 'o/jamat',
        profile: 'claude', model: null, ticketKeys: ['1'], ticketCount: 1,
        startedAt: now, deadlineAt: now + TriageJob.deadlineMsConst, state: 'running',
      }],
    }))
    const restarted = new TicketsStore(directory, { report })
    const reloaded = await restarted.read()
    expect(reloaded.ok && reloaded.document.runs[0]).toMatchObject({
      id: 'r-stale',
      state: 'interrupted',
      error: 'Interrupted, run again',
    })
  })

  it('wires triage dialog, model-profile validation, running/failed/done project sections and raw output dialog through TicketsSnapin', async () => {
    const t1 = ticket(1)
    const t2 = ticket(2, { waiting: 'user' })
    let resolveRun!: (answer: TriageRunAnswer) => void
    let markEntered!: () => void
    let runnerEntered = new Promise<void>((resolve) => { markEntered = resolve })
    const runner: TriageRunner = {
      run: () => new Promise<TriageRunAnswer>((resolve) => {
        resolveRun = resolve
        markEntered()
      }),
    }
    const kind: TrackerKind = {
      kind: 'fake', title: 'Fake', rules: ['all'],
      fields: [],
      capabilities: { priority: null, types: null, waiting: true, dependencies: 'none', write: { stage: false, comment: false, assign: false, close: false } },
      defaults: { rule: { kind: 'all' }, writeTriage: false, assignOnStart: false, fields: {} },
      validate: () => null,
      detect: async () => null,
      refOf: async () => null,
      open: () => ({
        whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
        list: async (): Promise<TrackerResult<TrackerListing>> => ({
          ok: true,
          value: { projects: [{ project: { key: 'o/jamat', name: 'o/jamat', url: 'https://tracker.test/o/jamat', locators: [{ kind: 'svn', url: `${svnRoot}/Jamat` }] }, totalOpen: 2, tickets: [t1, t2] }] },
        }),
        read: async (refs) => ({ ok: true, value: refs.map((ref) => [t1, t2].find((t) => t.ref.ticket === ref.ticket)!) }),
        setStage: async () => ({ ok: true, value: { label: '' } }),
        upsertMarkedComment: async () => ({ ok: true, value: undefined }),
        assign: async () => ({ ok: true, value: undefined }),
        close: async () => ({ ok: true, value: { alreadyClosed: false } }),
        labelUsage: async () => ({ ok: true, value: [] }),
        relabel: async () => ({ ok: true, value: undefined }),
      }),
    }
    const settings: TicketsSettings = {
      ...TicketsSettingsSchema.empty(),
      trackers: [{ id: 'fake-1', kind: 'fake', label: 'Fake', fields: {}, rule: { kind: 'all' }, writeTriage: false, assignOnStart: false }],
    }
    const ctx: SnapinContext = {
      sessions: { snapshot: () => ({ reconciled: true, sessions: [], categories: [], orphans: [] }), versioningMode: () => 'checkpoints' } as unknown as SnapinContext['sessions'],
      log: vi.fn(), now: () => now, changed: vi.fn(), invalidate: vi.fn(), items: () => [], startNow: vi.fn(),
      svn: {
        urlOf: async (): Promise<SvnResult<string>> => ({ ok: true, value: `${svnRoot}/Jamat` }),
        listAtHead: async () => ({ ok: true, value: [] }),
        changedNames: async () => ({ ok: true, value: [] }),
        externals: async () => ({ ok: true, value: [] }),
      },
      projects: { projects: async () => [{ categoryId: 'apps', categoryPath: '/catalog', projectPath: '/catalog/Jamat' }] },
    }
    const snapin = new TicketsSnapin({
      directory, trackers: new TrackerRegistry([kind]), report, triage: runner,
      readDocs: async () => ({ claudeMd: null, readmeMd: null }),
      settings: { read: () => settings, save: () => ({ ok: true }) },
    })
    await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })
    await TicketsTestFixtures.fetched(snapin)
    const scope = OverviewSections.projectScope('fake-1', 'o/jamat')

    // 1. Dialog for header `tickets.triage` lists sets with counts, account note and profile/model options.
    const dialog = await snapin.press(ctx, {}, { actionId: 'tickets.triage', scope, itemKeys: [] })
    expect(dialog).toMatchObject({ kind: 'input', form: { title: 'Use LLM to decide', submit: 'Run triage' } })
    if (dialog.kind === 'input') {
      const accountField = dialog.form.fields.find((f) => f.id === 'account')
      expect(accountField).toEqual({ kind: 'note', id: 'account', label: 'Account', text: 'account: chosen by Jamat (background)' })
      const setField = dialog.form.fields.find((f) => f.id === 'set')
      expect(setField).toMatchObject({
        kind: 'select', value: 'ready',
        options: [
          { value: 'ready', label: 'Ready, not yet triaged (1)' },
          { value: 'filtered', label: 'Current filter (2)' },
          { value: 'selection', label: 'Current selection (0)' },
        ],
      })
    }

    // 2. Mismatched model/profile is refused.
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.triage', scope, itemKeys: [], value: { set: 'filtered', profile: 'claude', model: 'gpt-5.4' } }))
      .toMatchObject({ kind: 'refused', code: 'invalid-value' })

    // 3. Start running -> project view shows progress section with Cancel and "Tab may be closed".
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.triage', scope, itemKeys: [], value: { set: 'filtered', profile: 'claude', model: '' } }))
      .toEqual({ kind: 'done' })
    const runningSections = await snapin.sections(ctx, {}, { scope, items: [], limit: 4 })
    const progress = runningSections.find((s): s is Extract<SnapinSection, { kind: 'progress' }> => s.kind === 'progress')
    expect(progress).toMatchObject({
      title: 'Triage running · Claude · 2 tickets',
      startedAt: now,
      deadlineAt: now + TriageJob.deadlineMsConst,
      rows: [{ label: 'Note', value: 'Tab may be closed' }],
      actions: [{ id: 'tickets.cancelTriage', label: 'Cancel', scope: 'kind', tone: 'danger' }],
    })

    // 4. Finish done -> notice with Open proposal (`proposal:<h>`).
    await runnerEntered
    resolveRun({
      kind: 'ok',
      value: {
        groups: [{ id: 'g1', title: 'Work', tickets: ['1'], level: 'implement', after: [], modeHint: 'wt', modeReason: '', reason: 'ready' }],
        notReady: [{ ticket: '2', reason: 'waiting' }],
      },
      raw: '{}',
    })
    await snapin['runtime']!.triage!.whenIdle(scope)
    const doneSections = await snapin.sections(ctx, {}, { scope, items: [], limit: 4 })
    const doneNotice = doneSections.find((s): s is Extract<SnapinSection, { kind: 'notice' }> => s.kind === 'notice')
    expect(doneNotice).toMatchObject({
      tone: 'info',
      text: '1 group · 1 not ready · 2 of 2 tickets placed',
      actions: [{
        id: 'tickets.openProposal',
        label: 'Open proposal',
        opens: { scope: `proposal:${scope.slice('project:'.length)}`, title: 'Jamat triage proposal' },
      }],
    })

    // 5. Failed run -> error notice with Show raw output (`submit: null` dialog) and Run again.
    runnerEntered = new Promise<void>((resolve) => { markEntered = resolve })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.estimate', scope, itemKeys: ['1'], value: { set: 'selection', profile: 'codex', model: '' } }))
      .toEqual({ kind: 'done' })
    await runnerEntered
    resolveRun({ kind: 'failed', reason: 'quota exceeded', raw: 'raw trace text' })
    await snapin['runtime']!.triage!.whenIdle(scope)
    const failedSections = await snapin.sections(ctx, {}, { scope, items: [], limit: 4 })
    expect(failedSections.find((s) => s.kind === 'notice' && s.tone === 'error')).toMatchObject({
      text: 'Triage failed: quota exceeded',
      actions: [
        { id: 'tickets.triageRaw', label: 'Show raw output' },
        { id: 'tickets.triage', label: 'Run again' },
      ],
    })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.triageRaw', scope, itemKeys: [] })).toEqual({
      kind: 'input',
      form: {
        title: 'Triage raw output',
        submit: null,
        fields: [{ kind: 'note', id: 'raw', label: 'Raw output', text: 'raw trace text' }],
      },
    })
    await snapin.stop()
  })
})

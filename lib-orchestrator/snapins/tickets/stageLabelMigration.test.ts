import { describe, expect, it, vi } from 'vitest'

import { StageLabelMigration, type MigrationBinding } from './stageLabelMigration'
import type { LabelUsage, RelabelStep, TicketRef, TicketTracker, TrackerProject, TrackerResult } from './trackers/ticketTracker.types'

function project(key: string): TrackerProject {
  return { key, name: key, url: `https://tracker.test/${key}`, locators: [] }
}

function ref(projectKey: string, ticket: number): TicketRef {
  return { tracker: 'fake-1', project: projectKey, ticket: String(ticket) }
}

function usage(projectKey: string, ticket: number, labels: string[]): LabelUsage {
  return { ref: ref(projectKey, ticket), displayRef: `${projectKey}#${ticket}`, labels }
}

function trackerOf(byProject: Map<string, LabelUsage[]>, relabel?: TicketTracker['relabel']): TicketTracker {
  return {
    whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
    list: async () => ({ ok: true, value: { projects: [] } }),
    read: async () => ({ ok: true, value: [] }),
    setStage: async () => ({ ok: true, value: { label: '' } }),
    upsertMarkedComment: async () => ({ ok: true, value: undefined }),
    assign: async () => ({ ok: true, value: undefined }),
    close: async () => ({ ok: true, value: { alreadyClosed: false } }),
    labelUsage: async (target) => ({ ok: true, value: structuredClone(byProject.get(target.key) ?? []) }),
    relabel: relabel ?? (async (target, step) => {
      const list = byProject.get(target.project) ?? []
      const entry = list.find((item) => item.ref.ticket === target.ticket)
      if (entry) {
        const next = entry.labels.filter((label) => !step.remove.includes(label))
        if (step.add !== null && !next.includes(`stage/${step.add}`)) next.push(`stage/${step.add}`)
        entry.labels = next
      }
      return { ok: true, value: undefined }
    }),
  }
}

describe('StageLabelMigration', () => {
  it('maps effort/* labels including plan-coop-deep, ignores unknown effort/* labels, and previews 0 after running', async () => {
    const state = new Map<string, LabelUsage[]>([
      ['o/a', [
        usage('o/a', 1, ['type/bug', 'effort/plan']),
        usage('o/a', 2, ['effort/plan-coop-deep']),
        usage('o/a', 3, ['effort/implement', 'stage/implement']),
        usage('o/a', 4, ['effort/huge', 'stage/plan']),
      ]],
    ])
    const tracker = trackerOf(state)
    const bindings: MigrationBinding[] = [{ project: project('o/a'), tracker }]
    const migration = new StageLabelMigration()
    const preview = await migration.preview(bindings, new AbortController().signal)
    expect(preview.totalEffort).toBe(3)
    expect(preview.totalConflicts).toBe(0)
    expect(preview.rows).toHaveLength(1)
    expect(preview.rows[0]!.plan).toEqual([
      { ref: ref('o/a', 1), displayRef: 'o/a#1', add: 'plan', remove: ['effort/plan'] },
      { ref: ref('o/a', 2), displayRef: 'o/a#2', add: 'plan-coop', remove: ['effort/plan-coop-deep'] },
      { ref: ref('o/a', 3), displayRef: 'o/a#3', add: null, remove: ['effort/implement'] },
    ])

    const ran = await migration.run(preview, new AbortController().signal)
    expect(ran).toEqual({ done: 3, failed: [] })
    expect(state.get('o/a')?.map((entry) => entry.labels)).toEqual([
      ['type/bug', 'stage/plan'],
      ['stage/plan-coop'],
      ['stage/implement'],
      ['effort/huge', 'stage/plan'],
    ])

    const second = await migration.preview(bindings, new AbortController().signal)
    expect(second.totalEffort).toBe(0)
    expect(second.rows[0]!.plan).toEqual([])
  })

  it('keeps an existing differing stage/* label, drops effort/*, and lists the ticket as a conflict', async () => {
    const state = new Map<string, LabelUsage[]>([
      ['o/a', [
        usage('o/a', 10, ['effort/plan', 'stage/implement']),
        usage('o/a', 11, ['effort/plan', 'effort/implement']),
      ]],
    ])
    const tracker = trackerOf(state)
    const migration = new StageLabelMigration()
    const preview = await migration.preview([{ project: project('o/a'), tracker }], new AbortController().signal)
    expect(preview.totalEffort).toBe(2)
    expect(preview.totalConflicts).toBe(2)
    expect(preview.rows[0]!.conflicts).toEqual([
      { ref: ref('o/a', 10), displayRef: 'o/a#10', kept: 'implement', dropped: ['effort/plan'] },
      { ref: ref('o/a', 11), displayRef: 'o/a#11', kept: 'plan', dropped: ['effort/plan', 'effort/implement'] },
    ])
    expect(preview.rows[0]!.plan).toEqual([
      { ref: ref('o/a', 10), displayRef: 'o/a#10', add: null, remove: ['effort/plan'] },
      { ref: ref('o/a', 11), displayRef: 'o/a#11', add: 'plan', remove: ['effort/plan', 'effort/implement'] },
    ])

    const ran = await migration.run(preview, new AbortController().signal)
    expect(ran).toEqual({ done: 2, failed: [] })
    expect(state.get('o/a')?.map((entry) => entry.labels)).toEqual([
      ['stage/implement'],
      ['stage/plan'],
    ])
  })

  it('keeps other tickets done when one fails and retries only the failed ticket on rerun', async () => {
    const state = new Map<string, LabelUsage[]>([
      ['o/a', [
        usage('o/a', 1, ['effort/plan']),
        usage('o/a', 2, ['effort/implement']),
        usage('o/a', 3, ['effort/plan-coop']),
      ]],
    ])
    let failTicket2 = true
    const calls: string[] = []
    const relabel = vi.fn(async (target: TicketRef, step: RelabelStep): Promise<TrackerResult<void>> => {
      calls.push(target.ticket)
      if (target.ticket === '2' && failTicket2) return { ok: false, error: { kind: 'unreachable', detail: 'timeout' } }
      const entry = state.get(target.project)!.find((item) => item.ref.ticket === target.ticket)!
      entry.labels = entry.labels.filter((label) => !step.remove.includes(label))
      if (step.add !== null) entry.labels.push(`stage/${step.add}`)
      return { ok: true, value: undefined }
    })
    const tracker = trackerOf(state, relabel)
    const bindings: MigrationBinding[] = [{ project: project('o/a'), tracker }]
    const migration = new StageLabelMigration()

    const firstPreview = await migration.preview(bindings, new AbortController().signal)
    const firstRun = await migration.run(firstPreview, new AbortController().signal)
    expect(firstRun).toEqual({
      done: 2,
      failed: [{ ref: ref('o/a', 2), displayRef: 'o/a#2', detail: 'timeout' }],
    })
    expect(calls).toEqual(['1', '2', '3'])

    failTicket2 = false
    calls.length = 0
    const secondPreview = await migration.preview(bindings, new AbortController().signal)
    expect(secondPreview.totalEffort).toBe(1)
    expect(secondPreview.rows[0]!.plan.map((step) => step.displayRef)).toEqual(['o/a#2'])

    const secondRun = await migration.run(secondPreview, new AbortController().signal)
    expect(secondRun).toEqual({ done: 1, failed: [] })
    expect(calls).toEqual(['2'])

    const thirdPreview = await migration.preview(bindings, new AbortController().signal)
    expect(thirdPreview.totalEffort).toBe(0)
  })
})

import { describe, expect, it } from 'vitest'

import type { OverviewTracker } from './overviewSections'
import { OverviewSections } from './overviewSections'
import type { CatalogProject } from './ticketBinder'
import type { TrackerInstance, TrackerKind, TrackerProject } from './trackers/ticketTracker.types'
import { TrackersSections } from './trackersSections'

const kind: TrackerKind = {
  kind: 'fake', title: 'Fake', rules: ['all', 'assignedToMe', 'hasLabel'],
  fields: [{ id: 'url', label: 'Server URL', kind: 'text', required: true }, { id: 'token', label: 'Token', kind: 'secret', required: true, hint: 'read only is enough' }],
  capabilities: { priority: null, types: null, waiting: false, dependencies: 'none', write: { stage: false, comment: false, assign: false, close: false } },
  defaults: { rule: { kind: 'all' }, writeTriage: false, assignOnStart: false, fields: {} },
  validate: () => null, detect: async () => null, refOf: async () => null, open: () => { throw new Error('not opened') },
}
const base: TrackerInstance = { id: 'fake-1', kind: 'fake', label: 'Fake', fields: { url: 'https://a.test', token: 't' }, rule: { kind: 'all' },
  writeTriage: false, assignOnStart: false }
const catalogProject = (projectPath: string): CatalogProject => ({ categoryId: 'apps', categoryPath: '/catalog', projectPath, url: null })
const project = (key: string): TrackerProject => ({ key, name: key, url: `https://tracker.test/${key}`, locators: [] })
const form = { label: 'Fake', 'field:url': 'https://a.test', 'field:token': 't', rule: ['all'], labels: [], writeTriage: false, assignOnStart: false }

describe('TrackersSections', () => {
  it('describes the kind fields as text and secret, names the rule options and summarizes an any rule', () => {
    const tracker: OverviewTracker = { instance: { ...base, rule: { kind: 'any', assignedToMe: true, labels: ['team/x'] }, writeTriage: true },
      kind, snapshot: null, fetching: false, projects: [] }
    const sections = TrackersSections.of({ now: 0, trackers: [tracker], kinds: [kind], selected: 'fake-1', draft: null })
    const formSection = sections.find((section) => section.kind === 'form')
    expect(formSection?.kind === 'form' && formSection.fields.map((field) => [field.kind, field.id, field.label])).toEqual([
      ['note', 'adapter', 'Adapter'], ['text', 'label', 'Label'], ['text', 'field:url', 'Server URL'], ['secret', 'field:token', 'Token (read only is enough)'],
      ['checks', 'rule', 'Which tickets concern us'], ['tags', 'labels', 'Labels'], ['toggle', 'writeTriage', 'Write triage'],
      ['toggle', 'assignOnStart', 'Assign on start'], ['note', 'preview', 'Preview'], ['note', 'projects', 'Projects']])
    const list = sections.find((section) => section.kind === 'table')
    expect(list?.kind === 'table' && list.rows[0].cells.summary.text).toBe('assigned to me, label team/x · write on')
  })

  it('turns form values into a tracker and refuses mixed or incomplete rules', () => {
    expect(TrackersSections.edited(base, kind, { ...form, rule: ['assignedToMe', 'hasLabel'], labels: ['team/x'], writeTriage: false, assignOnStart: true }))
      .toEqual({ ok: true, instance: { ...base, rule: { kind: 'any', assignedToMe: true, labels: ['team/x'] }, assignOnStart: false } })
    expect(TrackersSections.edited(base, kind, { ...form, rule: ['all', 'assignedToMe'] })).toMatchObject({ ok: false, code: 'invalid-value' })
    expect(TrackersSections.edited(base, kind, { ...form, rule: ['hasLabel'] })).toMatchObject({ ok: false, detail: 'Add at least one label' })
    expect(TrackersSections.edited(base, kind, { ...form, rule: [] })).toMatchObject({ ok: false, code: 'invalid-value' })
    expect(TrackersSections.edited(base, kind, 'save')).toMatchObject({ ok: false, code: 'invalid-value' })
  })

  it('offers an ambiguous project its candidates first and keeps the shared options for the other rows', () => {
    const jamat = catalogProject('/catalog/Jamat')
    const tools = catalogProject('/catalog/Group/Tools')
    const lib = catalogProject('/catalog/Group/Lib')
    const dialog = TrackersSections.bindForm([
      { tracker: 'fake-1', project: project('o/shared'), binding: { state: 'ambiguous', reason: 'pick one', candidates: [lib, tools] }, manual: undefined },
      { tracker: 'fake-1', project: project('o/house'), binding: { state: 'unbound', reason: 'kept unbound' },
        manual: { tracker: 'fake-1', project: 'o/house', target: null } },
    ], [jamat, tools, lib])
    expect(dialog).toMatchObject({ title: 'Bind 2 projects', submit: 'Bind' })
    const field = dialog.fields[0]
    if (field.kind !== 'choicePerRow') throw new Error('Expected a per-row choice')
    expect(field.options.map((option) => option.label)).toEqual(['automatic', 'not bound', 'Jamat', 'Group/Tools', 'Group/Lib'])
    expect(field.rows[0].options?.map((option) => option.label)).toEqual(['Group/Lib', 'Group/Tools', 'automatic', 'not bound', 'Jamat'])
    expect(field.rows[1]).toEqual({ key: OverviewSections.projectScope('fake-1', 'o/house'), label: 'o/house', value: 'none' })
  })

  it('replaces a manual binding, drops it for automatic and refuses an unknown row or project', () => {
    const jamat = catalogProject('/catalog/Jamat')
    const rows = [{ tracker: 'fake-1', project: project('o/house'), binding: { state: 'unbound' as const, reason: 'kept unbound' },
      manual: { tracker: 'fake-1', project: 'o/house', target: null } }]
    const key = OverviewSections.projectScope('fake-1', 'o/house')
    const existing = [{ tracker: 'fake-1', project: 'o/house', target: null }, { tracker: 'other-1', project: 'o/house', target: null }]
    const dialog = TrackersSections.bindForm(rows, [jamat]).fields[0]
    const jamatValue = dialog.kind === 'choicePerRow' ? dialog.options[2].value : ''
    expect(TrackersSections.rebound(rows, [jamat], existing, { bindings: { [key]: jamatValue } })).toEqual({ ok: true, bindings: [
      { tracker: 'other-1', project: 'o/house', target: null }, { tracker: 'fake-1', project: 'o/house', target: { categoryId: 'apps', projectPath: '/catalog/Jamat' } }] })
    expect(TrackersSections.rebound(rows, [jamat], existing, { bindings: { [key]: 'auto' } })).toEqual({ ok: true,
      bindings: [{ tracker: 'other-1', project: 'o/house', target: null }] })
    expect(TrackersSections.rebound(rows, [jamat], existing, { bindings: { 'project:000000000000': 'auto' } })).toMatchObject({ ok: false })
    expect(TrackersSections.rebound(rows, [jamat], existing, { bindings: { [key]: '["apps","/gone"]' } })).toMatchObject({ ok: false })
  })

  it('shows the effort/* migration banner with action when writable and hides the button with reason when writing is off', () => {
    const writableKind: TrackerKind = { ...kind, capabilities: { ...kind.capabilities, write: { ...kind.capabilities.write, stage: true } } }
    const writable: OverviewTracker = { instance: { ...base, writeTriage: true }, kind: writableKind, snapshot: null, fetching: false, projects: [] }
    const migration = new Map([['fake-1', { effortCount: 3, running: false, result: null }]])
    const withButton = TrackersSections.of({ now: 0, trackers: [writable], kinds: [writableKind], selected: 'fake-1', draft: null, migration })
    expect(withButton).toContainEqual({
      kind: 'notice', tone: 'warning', text: '3 tickets still use effort/*',
      actions: [{ id: 'tickets.migrateStages:fake-1', label: 'Move to stage/*…', scope: 'kind', tone: 'primary' }],
    })

    const writeOff: OverviewTracker = { ...writable, instance: { ...base, writeTriage: false } }
    const hidden = TrackersSections.of({ now: 0, trackers: [writeOff], kinds: [writableKind], selected: 'fake-1', draft: null, migration })
    expect(hidden).toContainEqual({
      kind: 'notice', tone: 'warning', text: '3 tickets still use effort/* · Turn on Write triage to migrate labels.',
    })
  })

  it('builds a migration preview dialog naming counts, conflicts and read errors, or submit null when zero', () => {
    const empty = TrackersSections.migrationPreviewForm('Fake', { rows: [], totalEffort: 0, totalConflicts: 0 })
    expect(empty).toMatchObject({ title: 'Move effort/* labels to stage/*', submit: null })

    const populated = TrackersSections.migrationPreviewForm('Fake', {
      totalEffort: 2,
      totalConflicts: 1,
      rows: [
        {
          project: 'Jamat',
          projectKey: 'o/jamat',
          effort: 2,
          conflicts: [{ ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '3' }, displayRef: 'o/jamat#3', kept: 'implement', dropped: ['effort/plan'] }],
          plan: [
            { ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '1' }, displayRef: 'o/jamat#1', add: 'plan', remove: ['effort/plan'] },
            { ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '3' }, displayRef: 'o/jamat#3', add: null, remove: ['effort/plan'] },
          ],
        },
        { project: 'Tools', projectKey: 'o/tools', effort: 0, conflicts: [], plan: [], error: 'unreachable' },
      ],
    })
    expect(populated.submit).toBe('Move to stage/*')
    expect(populated.fields.find((field) => field.id === 'conflicts')).toMatchObject({
      kind: 'note', tone: 'attention', text: 'o/jamat#3: keeps stage/implement, drops effort/plan',
    })
    expect(populated.fields.find((field) => field.id === 'error:o/tools')).toMatchObject({
      kind: 'note', tone: 'error', text: 'Could not read labels: unreachable',
    })
  })
})

import type { SnapinForm, SnapinFormField, SnapinOption, SnapinPressValue, SnapinSection } from '../snapinsApi.types'
import { OverviewSections, type OverviewTracker } from './overviewSections'
import type { MigrationPreview, MigrationRunResult } from './stageLabelMigration'
import type { Binding, CatalogProject } from './ticketBinder'
import type { TicketBindingSetting, TicketBindingTarget } from './ticketsSettings'
import { ConcernRules } from './trackers/concernRules'
import type { ConcernOption, ConcernRule, TrackerInstance, TrackerKind, TrackerProject } from './trackers/ticketTracker.types'

export interface TrackerMigrationState {
  effortCount: number
  running: boolean
  result: MigrationRunResult | null
}

export interface TrackersInput {
  now: number
  trackers: OverviewTracker[]
  kinds: TrackerKind[]
  /** The tracker whose form is shown: a saved tracker id or the draft's id. */
  selected: string | null
  /** A tracker added in this tab and not saved yet. */
  draft: { instance: TrackerInstance; kind: TrackerKind } | null
  /** Per saved tracker id, stage-label migration state for its bound projects. */
  migration?: ReadonlyMap<string, TrackerMigrationState>
}
/** One tracker project offered in the Bind… dialog. */
export interface BindRow { tracker: string; project: TrackerProject; binding: Binding; manual: TicketBindingSetting | undefined }
export type TrackerEdit = { ok: true; instance: TrackerInstance } | { ok: false; code: 'invalid-value' | 'refused'; detail: string }
export type BindEdit = { ok: true; bindings: TicketBindingSetting[] } | { ok: false; detail: string }

/** The Trackers tab and its Bind… dialog as snap-in data; every label is composed here. */
export class TrackersSections {
  private static readonly ruleLabelsConst: Record<ConcernOption, string> = {
    all: 'all tickets', assignedToMe: 'assigned to me', createdByMe: 'created by me', hasLabel: 'has label', mentionsMe: 'mentions me',
  }

  static of(input: TrackersInput): SnapinSection[] {
    const sections: SnapinSection[] = [{ kind: 'header', title: 'Trackers', actions: [] }]
    const listed = [...input.trackers.map((tracker) => ({ instance: tracker.instance, tracker })),
      ...(input.draft ? [{ instance: input.draft.instance, tracker: null }] : [])]
    sections.push({ kind: 'table', columns: [{ id: 'status', label: '', align: 'start' }, { id: 'tracker', label: 'Tracker', align: 'start' },
      { id: 'summary', label: 'Settings', align: 'start' }],
    rows: listed.map(({ instance, tracker }) => ({ key: instance.id, selectable: false, actions: [], cells: {
      status: { text: '●', tone: tracker ? OverviewSections.tone(tracker, input.now) : 'neutral' },
      tracker: { text: tracker ? instance.label : `${instance.label} (not saved)`, ...(instance.id === input.selected ? { tone: 'active' as const } : {}),
        press: { actionId: 'tickets.select', itemKeys: [instance.id] } },
      summary: { text: TrackersSections.summary(instance) } } })),
    actions: [], empty: 'No tracker connected' })
    sections.push({ kind: 'choices', id: 'add', label: 'Add tracker', display: 'chips', actionId: 'tickets.addTracker',
      options: input.kinds.map((kind) => ({ value: kind.kind, label: `+ Add ${kind.title}`, selected: false })) })
    const tracker = input.trackers.find((entry) => entry.instance.id === input.selected)
    if (tracker) {
      const migration = input.migration?.get(tracker.instance.id)
      if (migration) sections.push(...TrackersSections.migrationNotices(tracker, migration))
      sections.push(TrackersSections.form(tracker.instance, tracker.kind, tracker))
    }
    else if (input.draft && input.draft.instance.id === input.selected) sections.push(TrackersSections.form(input.draft.instance, input.draft.kind, null))
    return sections
  }

  /** Migration banner and latest run outcome for one tracker; writing off hides the button and names why. */
  static migrationNotices(tracker: OverviewTracker, state: TrackerMigrationState): SnapinSection[] {
    const notices: SnapinSection[] = []
    if (state.running)
      notices.push({ kind: 'notice', tone: 'info', text: 'Moving effort/* labels to stage/*…' })
    else if (state.result) {
      const { done, failed } = state.result
      if (failed.length === 0)
        notices.push({ kind: 'notice', tone: 'info', text: done === 0 ? 'No tickets needed migration.'
          : `Moved ${done} ${done === 1 ? 'ticket' : 'tickets'} to stage/*.` })
      else
        notices.push({ kind: 'notice', tone: 'error',
          text: `Moved ${done} ${done === 1 ? 'ticket' : 'tickets'} to stage/*; ${failed.length} failed: `
            + failed.map((entry) => `${entry.displayRef}: ${entry.detail}`).join('; ') })
    }
    if (state.effortCount > 0 && !state.running) {
      const base = `${state.effortCount} ${state.effortCount === 1 ? 'ticket still uses' : 'tickets still use'} effort/*`
      if (!tracker.instance.writeTriage)
        notices.push({ kind: 'notice', tone: 'warning', text: `${base} · Turn on Write triage to migrate labels.` })
      else if (!tracker.kind.capabilities.write.stage)
        notices.push({ kind: 'notice', tone: 'warning', text: `${base} · ${tracker.kind.title} cannot write stage labels.` })
      else
        notices.push({ kind: 'notice', tone: 'warning', text: base,
          actions: [{ id: `tickets.migrateStages:${tracker.instance.id}`, label: 'Move to stage/*…', scope: 'kind', tone: 'primary' }] })
    }
    return notices
  }

  /** Preview dialog for `Move to stage/*…`: per-project counts, conflicts and any read errors. */
  static migrationPreviewForm(trackerLabel: string, preview: MigrationPreview): SnapinForm {
    const fields: SnapinFormField[] = []
    const affected = preview.rows.filter((row) => row.effort > 0)
    const errors = preview.rows.filter((row) => row.error !== undefined)
    if (preview.totalEffort === 0 && errors.length === 0) {
      fields.push({ kind: 'note', id: 'summary', label: trackerLabel, text: 'No open tickets use effort/* labels.' })
      return { title: 'Move effort/* labels to stage/*', submit: null, fields }
    }
    const summaryParts = [`${preview.totalEffort} ${preview.totalEffort === 1 ? 'ticket' : 'tickets'} across `
      + `${affected.length} ${affected.length === 1 ? 'project' : 'projects'} will move to stage/*`]
    if (preview.totalConflicts > 0)
      summaryParts.push(`${preview.totalConflicts} ${preview.totalConflicts === 1 ? 'conflict' : 'conflicts'}`)
    fields.push({ kind: 'note', id: 'summary', label: trackerLabel, text: `${summaryParts.join(' · ')}.` })
    for (const row of preview.rows) {
      if (row.error !== undefined)
        fields.push({ kind: 'note', id: `error:${row.projectKey}`, label: row.project, text: `Could not read labels: ${row.error}`, tone: 'error' })
      else if (row.effort > 0) {
        const changes = row.plan.map((step) => step.add === null
          ? `${step.displayRef} (drop ${step.remove.join(', ')})`
          : `${step.displayRef} → stage/${step.add}`).join(', ')
        fields.push({ kind: 'note', id: `project:${row.projectKey}`, label: row.project,
          text: `${row.effort} ${row.effort === 1 ? 'ticket' : 'tickets'}: ${changes}` })
      }
    }
    const conflicts = preview.rows.flatMap((row) => row.conflicts)
    if (conflicts.length > 0)
      fields.push({
        kind: 'note',
        id: 'conflicts',
        label: 'Conflicts',
        tone: 'attention',
        text: conflicts.map((entry) => `${entry.displayRef}: keeps stage/${entry.kept}, drops ${entry.dropped.join(', ')}`).join('\n'),
      })
    return {
      title: 'Move effort/* labels to stage/*',
      submit: preview.totalEffort > 0 ? 'Move to stage/*' : null,
      fields,
    }
  }

  /** The tracker's settings as the form fields the kind describes, with the preview of its last fetch. */
  static form(instance: TrackerInstance, kind: TrackerKind, tracker: OverviewTracker | null): Extract<SnapinSection, { kind: 'form' }> {
    const used = instance.rule.kind === 'all' ? ['all'] : ConcernRules.options(instance.rule)
    const fields: SnapinFormField[] = [
      { kind: 'note', id: 'adapter', label: 'Adapter', text: kind.title },
      { kind: 'text', id: 'label', label: 'Label', value: instance.label },
      ...kind.fields.map((field): SnapinFormField => {
        const label = field.hint ? `${field.label} (${field.hint})` : field.label
        const value = instance.fields[field.id] ?? ''
        switch (field.kind) {
          case 'text': return { kind: 'text', id: `field:${field.id}`, label, value }
          case 'secret': return { kind: 'secret', id: `field:${field.id}`, label, value }
          default: throw new Error(`Unknown tracker field kind ${String(field.kind satisfies never)}`)
        }
      }),
      { kind: 'checks', id: 'rule', label: 'Which tickets concern us', values: used,
        options: kind.rules.map((option) => ({ value: option, label: TrackersSections.ruleLabelsConst[option] })) },
      ...(kind.rules.includes('hasLabel') ? [{ kind: 'tags' as const, id: 'labels', label: 'Labels',
        values: instance.rule.kind === 'any' ? instance.rule.labels ?? [] : [] }] : []),
      { kind: 'toggle', id: 'writeTriage', label: 'Write triage', value: instance.writeTriage },
      { kind: 'toggle', id: 'assignOnStart', label: 'Assign on start', value: instance.assignOnStart, disabledUnless: 'writeTriage' },
      { kind: 'note', id: 'preview', label: 'Preview', text: TrackersSections.preview(tracker) },
      { kind: 'note', id: 'projects', label: 'Projects', text: TrackersSections.bound(tracker) },
    ]
    return { kind: 'form', title: tracker ? instance.label : `New ${kind.title} tracker`, fields, actions: [
      { id: `tickets.saveTracker:${instance.id}`, label: 'Save', scope: 'kind', tone: 'primary' },
      ...(tracker ? [{ id: `tickets.bind:${instance.id}`, label: 'Bind…', scope: 'kind' as const, tone: 'secondary' as const }] : []),
    ] }
  }

  /** The tracker the form's values describe; the kind's options and the boolean shapes are checked here. */
  static edited(base: TrackerInstance, kind: TrackerKind, value: SnapinPressValue | undefined): TrackerEdit {
    if (value === undefined || typeof value === 'string') return { ok: false, code: 'invalid-value', detail: 'Save sends the tracker form' }
    const options = value.rule
    const labels = value.labels ?? []
    if (!Array.isArray(options) || !Array.isArray(labels) || typeof value.writeTriage !== 'boolean' || typeof value.assignOnStart !== 'boolean')
      return { ok: false, code: 'invalid-value', detail: 'The tracker form is incomplete' }
    const unknown = options.find((option) => !kind.rules.includes(option as ConcernOption))
    if (unknown !== undefined) return { ok: false, code: 'invalid-value', detail: `${kind.title} does not offer the concern rule option ${unknown}` }
    let rule: ConcernRule
    if (options.includes('all')) {
      if (options.length > 1) return { ok: false, code: 'invalid-value', detail: 'Choose all tickets or the other options, not both' }
      rule = { kind: 'all' }
    } else {
      if (options.length === 0) return { ok: false, code: 'invalid-value', detail: 'Choose which tickets concern us' }
      if (options.includes('hasLabel') && labels.length === 0) return { ok: false, code: 'invalid-value', detail: 'Add at least one label' }
      rule = { kind: 'any', ...(options.includes('assignedToMe') ? { assignedToMe: true } : {}),
        ...(options.includes('createdByMe') ? { createdByMe: true } : {}), ...(options.includes('mentionsMe') ? { mentionsMe: true } : {}),
        ...(options.includes('hasLabel') ? { labels: [...labels] } : {}) }
    }
    const fields: Record<string, string> = {}
    for (const field of kind.fields) {
      const entered = value[`field:${field.id}`]
      if (entered !== undefined && typeof entered !== 'string') return { ok: false, code: 'invalid-value', detail: `${field.label} must be text` }
      fields[field.id] = (entered ?? base.fields[field.id] ?? '').trim()
    }
    const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim() : kind.title
    const invalid = kind.validate(fields)
    if (invalid !== null) return { ok: false, code: 'refused', detail: invalid }
    return { ok: true, instance: { ...base, label, fields, rule, writeTriage: value.writeTriage,
      assignOnStart: value.writeTriage && value.assignOnStart } }
  }

  /** The Bind… dialog: one row per tracker project, candidates first, then automatic, not bound and the catalog. */
  static bindForm(rows: BindRow[], catalog: CatalogProject[]): SnapinForm {
    const option = (project: CatalogProject): SnapinOption => ({ value: TrackersSections.targetValue(project),
      label: TrackersSections.projectLabel(project) })
    const base: SnapinOption[] = [{ value: 'auto', label: 'automatic' }, { value: 'none', label: 'not bound' }, ...catalog.map(option)]
    return { title: rows.length === 1 ? `Bind ${rows[0].project.name}` : `Bind ${rows.length} projects`, submit: 'Bind', fields: [{
      kind: 'choicePerRow', id: 'bindings', label: 'Jamat project', options: base,
      rows: rows.map((row) => {
        const candidates = row.binding.state === 'ambiguous' ? row.binding.candidates.map(option) : []
        const current = row.manual === undefined ? 'auto' : row.manual.target === null ? 'none' : TrackersSections.targetValue(row.manual.target)
        return { key: OverviewSections.projectScope(row.tracker, row.project.key), label: row.project.name, value: current,
          ...(candidates.length ? { options: [...candidates, ...base.filter((entry) => !candidates.some((first) => first.value === entry.value))] } : {}) }
      }) }] }
  }

  /** The manual bindings after a Bind… Submit; rows left automatic lose their manual binding. */
  static rebound(rows: BindRow[], catalog: CatalogProject[], existing: TicketBindingSetting[], value: SnapinPressValue | undefined): BindEdit {
    const chosen = typeof value === 'object' ? value.bindings : undefined
    if (typeof chosen !== 'object' || Array.isArray(chosen)) return { ok: false, detail: 'Bind sends one choice per project' }
    const next = [...existing]
    for (const [key, choice] of Object.entries(chosen)) {
      const row = rows.find((entry) => OverviewSections.projectScope(entry.tracker, entry.project.key) === key)
      if (!row) return { ok: false, detail: 'A project of this dialog is no longer listed' }
      const index = next.findIndex((entry) => entry.tracker === row.tracker && entry.project === row.project.key)
      if (index >= 0) next.splice(index, 1)
      if (choice === 'auto') continue
      if (choice === 'none') { next.push({ tracker: row.tracker, project: row.project.key, target: null }); continue }
      const target = catalog.find((project) => TrackersSections.targetValue(project) === choice)
      if (!target) return { ok: false, detail: `${row.project.name}: the chosen Jamat project is no longer in the catalog` }
      next.push({ tracker: row.tracker, project: row.project.key, target: { categoryId: target.categoryId, projectPath: target.projectPath } })
    }
    return { ok: true, bindings: next }
  }

  private static summary(instance: TrackerInstance): string {
    const rule = instance.rule.kind === 'all' ? TrackersSections.ruleLabelsConst.all
      : ConcernRules.options(instance.rule).map((option) => option === 'hasLabel' && instance.rule.kind === 'any'
        ? `label ${(instance.rule.labels ?? []).join(', ')}` : TrackersSections.ruleLabelsConst[option]).join(', ')
    return [rule, instance.writeTriage ? 'write on' : 'read only', ...(instance.assignOnStart ? ['assign on start'] : [])].join(' · ')
  }

  private static bound(tracker: OverviewTracker | null): string {
    const names = (tracker?.projects ?? []).flatMap(({ binding }) => binding.state === 'bound'
      ? [binding.target.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? binding.target.projectPath] : [])
    return names.length ? `${names.length} bound: ${names.join(', ')}` : 'none bound'
  }

  private static preview(tracker: OverviewTracker | null): string {
    if (!tracker?.snapshot || tracker.snapshot.fetchedAt === 0) return 'Not loaded yet'
    const bound = tracker.projects.filter(({ binding }) => binding.state === 'bound')
    const concern = bound.reduce((total, { entry }) => total + entry.tickets.length, 0)
    const open = bound.reduce((total, { entry }) => total + entry.totalOpen, 0)
    return `${concern} of ${open} open tickets in ${bound.length} bound projects concern us`
  }

  private static targetValue(target: TicketBindingTarget): string { return JSON.stringify([target.categoryId, target.projectPath]) }

  private static projectLabel(project: CatalogProject): string {
    const relative = project.projectPath.slice(project.categoryPath.length).replace(/^[\\/]+/, '')
    return relative || project.projectPath
  }
}

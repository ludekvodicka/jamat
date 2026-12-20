import { join } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { ErrorText } from '../shared/errorText'
import { PathCompare } from '../shared/pathCompare'
import { SessionTitle } from '../sessionManager/records/sessionTitle'
import { SessionWorkingDirectory } from '../sessionManager/sessionWorkingDirectory'
import type { SessionInfo, SessionsSnapshot } from '../sessionManager/sessionManagerApi.types'
import { admit, isOpen, pathsConflict, type AdmissionInput } from './shared/admission'
import { AttemptItemsRules } from './shared/attemptItems'
import { endAttempt, holderOf, newestOf, sessionOf, setupRunning } from './shared/attemptState'
import { PassLauncher } from './shared/passLauncher'
import { PassSettler } from './shared/passSettler'
import { PassReconciler } from './shared/passReconciler'
import { Presentation } from './shared/presentation'
import type { AttemptItems, AttemptRecord, SnapinContext, SnapinDefinition, SnapinItem, SnapinPressRequest, StartNowAnswer } from './shared/snapinContract'
import { SnapinLog } from './shared/snapinLog'
import { SnapinStore } from './shared/snapinStore'
import { TickGuard } from './shared/tickGuard'
import type { SnapinAction, SnapinKindState, SnapinPressed, SnapinPresentationPort, SnapinPressValue, SnapinResult, SnapinSection,
  SnapinsSettings, SnapinsSettingsView, SnapinView } from './snapinsApi.types'

interface KindRuntime {
  definition: SnapinDefinition
  store: SnapinStore
  log: SnapinLog
  pendingLogs: Promise<void>
  items: SnapinItem[]
  listingAt: number | null
  listingError: string | null
  listedValues: string | null
  holds: Map<string, string>
  launcher?: PassLauncher
  settler?: PassSettler
  reconciler?: PassReconciler
  latch: string | null
  ready: boolean
  commands: { actionId: string; itemKeys: string[] }[]
  view: SnapinView | null
  relist: boolean
  sourceChanged: boolean
  /** `due`: present when a tick began, so that tick answers it; a later one waits for the next tick. */
  starts: { itemKey: string; due: boolean; done(answer: StartNowAnswer): void }[]
}

export interface PlanFileAttempt {
  source: string
  record: AttemptRecord
  session: SessionInfo | undefined
  holds: boolean
}

export interface SnapinsManagerOptions {
  perf?: import('../perfMonitor/perfSpans').PerfSpans
  definitions: SnapinDefinition[]
  ports: Pick<SnapinContext, 'sessions' | 'svn' | 'projects'>
  settings(): SnapinsSettings
  agentLanguage?(): string | undefined
  directory: string
  onChanged(kind: string): void
  report(message: string): void
  now?(): number
  presentation?: SnapinPresentationPort
}

export class SnapinsManager {
  private readonly kinds: Map<string, KindRuntime>
  private readonly options: SnapinsManagerOptions
  private readonly now: () => number
  private ticking: Promise<void> | null
  private again: boolean
  private stopped: boolean
  private timer: ReturnType<typeof setTimeout> | null
  private readonly presentation: Presentation | undefined

  constructor(options: SnapinsManagerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.kinds = new Map(options.definitions.map((definition) => {
      const directory = join(options.directory, definition.kind)
      return [definition.kind, { definition,
        store: new SnapinStore(directory, definition.kind, { now: this.now, report: options.report }),
        log: new SnapinLog(directory, options.report), pendingLogs: Promise.resolve(), items: [], listingAt: null, listingError: null,
        latch: null, ready: false, commands: [], view: null, listedValues: null, holds: new Map(), relist: false, sourceChanged: false, starts: [] }]
    }))
    if (this.kinds.size !== options.definitions.length) throw new Error('Duplicate snap-in kind')
    this.ticking = null
    this.again = false
    this.stopped = false
    this.timer = null
    this.presentation = options.presentation ? new Presentation(options.presentation, this.now, () => this.stopped) : undefined
    for (const [kind, value] of this.kinds) {
      value.launcher = new PassLauncher({ definition: value.definition, store: value.store, context: this.context(value),
        directory: join(options.directory, kind), settings: options.settings, agentLanguage: options.agentLanguage,
        values: () => this.values(kind),
        stopped: () => this.stopped, hold: (key, text) => value.holds.set(key, text),
        refuse: (key, text) => { const item = value.items.find((entry) => entry.key === key); if (item) item.hold = text },
        presentation: this.presentation })
      value.settler = new PassSettler({ definition: value.definition, store: value.store, context: this.context(value),
        directory: join(options.directory, kind), stopped: () => this.stopped, presentation: this.presentation })
      value.reconciler = new PassReconciler(value.settler)
    }
  }

  /** The context a kind's source acts in, for a request the composition root routes to that source. */
  contextOf(kind: string): SnapinContext | null {
    const value = this.kinds.get(kind)
    return value ? this.context(value) : null
  }

  list(): { kinds: { kind: string; title: string; state: SnapinKindState }[] } {
    return { kinds: [...this.kinds].map(([kind, value]) => ({ kind, title: value.definition.title, state: this.state(value) })) }
  }

  async settingsView(): Promise<SnapinsSettingsView> {
    const settings = structuredClone(this.options.settings())
    const kinds = []
    for (const [kind, value] of this.kinds)
      kinds.push({ kind, title: value.definition.title,
        fields: await value.definition.settings.fields(settings.kinds[kind] ?? {}, this.context(value)) })
    return { settings, kinds }
  }

  async view(kind: string, scope?: string): Promise<SnapinResult<SnapinView>> {
    const value = this.kinds.get(kind)
    if (!value) return { ok: false, code: 'unknown-kind', detail: `Unknown snap-in ${kind}` }
    const base = structuredClone(value.view ?? await this.compose(value, 0))
    const definition = value.definition
    if (!definition.sections)
      return scope === undefined ? { ok: true, value: base } : { ok: false, code: 'unknown-scope', detail: `Unknown scope ${scope}` }
    // The unscoped view is the source's overview of every scope, so it receives every item.
    const items = base.sections.flatMap((section) => section.kind === 'items' ? section.groups.flatMap((group) => group.items) : [])
      .filter((item) => scope === undefined || item.scope === scope)
    let own: SnapinSection[]
    try {
      own = await definition.sections(this.context(value), structuredClone(this.values(kind)),
        { scope: scope ?? null, items, limit: this.options.settings().limit })
    }
    catch (error) { own = [{ kind: 'notice', tone: 'error', text: ErrorText.of(error) }] }
    const notices = base.sections.filter((section) => section.kind === 'notice')
    const log = scope === undefined ? base.sections.filter((section) => section.kind === 'log') : []
    return { ok: true, value: { ...base, ...(scope === undefined ? {} : { scope }), sections: [...notices, ...own, ...log] } }
  }

  async press(kind: string, actionId: string, itemKeys: string[] = [],
    extra: { scope?: string; value?: SnapinPressValue } = {}): Promise<SnapinResult<SnapinPressed>> {
    if (this.stopped) return { ok: false, code: 'stopping', detail: 'Snap-ins are stopping' }
    const value = this.kinds.get(kind)
    if (!value) return { ok: false, code: 'unknown-kind', detail: `Unknown snap-in ${kind}` }
    if (value.latch !== null) return { ok: false, code: 'kind-latched', detail: value.latch }
    const shared = ['shared.refresh', 'shared.solveSelected', 'shared.solveAll', 'shared.pause', 'shared.resume',
      'shared.dequeue', 'shared.startAnyway', 'shared.approveSetup', 'shared.openWorker', 'shared.openHolder', 'shared.release', 'shared.restart']
    if (!actionId.startsWith('shared.')) return this.sourcePress(value, { actionId, scope: extra.scope ?? null, itemKeys: [...itemKeys],
      ...(extra.value === undefined ? {} : { value: extra.value }) })
    if (!shared.includes(actionId)) return { ok: false, code: 'unknown-action', detail: `Unknown action ${actionId}` }
    if (itemKeys.some((key) => !value.items.some((item) => item.key === key) && !value.store.current.attempts.some((a) => a.itemKey === key))
      || (['shared.dequeue', 'shared.startAnyway', 'shared.approveSetup', 'shared.openWorker', 'shared.openHolder', 'shared.release', 'shared.restart'].includes(actionId) && itemKeys.length !== 1))
      return { ok: false, code: 'invalid-items', detail: 'The selected items are no longer listed' }
    if (actionId === 'shared.openWorker' || actionId === 'shared.openHolder') return this.openWorker(value, itemKeys[0]!, actionId)
    if (value.ready) {
      const refusal = this.eligibility(value, actionId, itemKeys)
      if (refusal) return refusal
    }
    if (actionId === 'shared.refresh') this.shown(value, extra.scope ?? null)
    value.commands.push({ actionId, itemKeys: [...itemKeys] })
    this.wake()
    return { ok: true, value: { accepted: true } }
  }

  private async sourcePress(value: KindRuntime, request: SnapinPressRequest): Promise<SnapinResult<SnapinPressed>> {
    const answer = await value.definition.press(this.context(value), structuredClone(this.values(value.definition.kind)), request)
    switch (answer.kind) {
      case 'done':
        value.sourceChanged = true
        if (answer.enqueue?.length || answer.release?.length) value.relist = true
        if (answer.enqueue?.length) value.commands.push({ actionId: 'shared.solveSelected', itemKeys: [...answer.enqueue] })
        for (const key of answer.release ?? []) value.commands.push({ actionId: 'shared.release', itemKeys: [key] })
        this.wake()
        return { ok: true, value: { accepted: true } }
      case 'refused': return { ok: false, code: answer.code, detail: answer.detail }
      case 'input': return { ok: true, value: { input: answer.form } }
      default: throw new Error(`Unknown press answer ${JSON.stringify(answer satisfies never)}`)
    }
  }

  private shown(value: KindRuntime, scope: string | null): void {
    try { value.definition.shown?.(this.context(value), structuredClone(this.values(value.definition.kind)), scope) }
    catch (error) { void this.failed(value, error) }
  }

  /** The items of the attempt the session works for, of any kind; null when that attempt has none. */
  itemsOf(sessionId: string): SnapinResult<AttemptItems | null> {
    const found = this.attemptOfSession(sessionId)
    if (!found) return { ok: false, code: 'no-attempt', detail: `Session ${sessionId} works for no snap-in attempt` }
    return { ok: true, value: found.record.items ? structuredClone(found.record.items) : null }
  }

  /**
   * Replaces the item set of the session's attempt. A ticket session names its plan file here; a plan or task
   * session keeps the file it was opened with. An id another attempt of the same file holds refuses, naming it.
   */
  async setItems(sessionId: string, request: { path?: string; ids: string[] }): Promise<SnapinResult<AttemptItems>> {
    const problem = AttemptItemsRules.problemOf(request.ids)
    if (problem !== null) return { ok: false, code: 'invalid-items', detail: problem }
    const found = this.attemptOfSession(sessionId)
    if (!found) return { ok: false, code: 'no-attempt', detail: `Session ${sessionId} works for no snap-in attempt` }
    const path = request.path === undefined ? found.record.items?.path : await this.catalogFile(request.path)
    if (path === undefined) return { ok: false, code: 'invalid-items', detail: 'The attempt has no file; name it with --path' }
    if (path === null) return { ok: false, code: 'not-a-file', detail: `${request.path} is no file inside a catalog project` }
    const holder = AttemptItemsRules.holderOf(this.attemptsWithSessions(), path, request.ids, found.record.attemptId)
    if (holder) return { ok: false, code: 'overlap',
      detail: `${holder.ids.join(', ')} of ${path} are held by ${holder.record.title} (attempt ${holder.record.attemptId.slice(0, 8)})` }
    return this.writeItems(found, (items) => AttemptItemsRules.withSet(items, path, request.ids))
  }

  /** Replaces the delivered ids of the session's attempt: a subset of its set; an empty list withdraws them all. */
  async deliver(sessionId: string, ids: string[]): Promise<SnapinResult<AttemptItems>> {
    const problem = AttemptItemsRules.problemOf(ids)
    if (problem !== null) return { ok: false, code: 'invalid-items', detail: problem }
    const found = this.attemptOfSession(sessionId)
    if (!found) return { ok: false, code: 'no-attempt', detail: `Session ${sessionId} works for no snap-in attempt` }
    const items = found.record.items
    if (!items) return { ok: false, code: 'invalid-items', detail: 'The attempt has no items; set them first' }
    const outside = ids.filter((id) => !items.set.includes(id))
    if (outside.length) return { ok: false, code: 'invalid-items', detail: `${outside.join(', ')} are not items of this attempt` }
    return this.writeItems(found, (current) => ({ ...current!, delivered: [...ids] }))
  }

  /** The items of an attempt of any kind, by its id; null when it has none or is gone. */
  attemptItems(attemptId: string): AttemptItems | null {
    const found = this.attemptById(attemptId)
    return found?.record.items ? structuredClone(found.record.items) : null
  }

  /** Adds ids of the attempt's set to its applied items: the after-commit command ran for them. */
  async markApplied(attemptId: string, ids: readonly string[]): Promise<boolean> {
    const found = this.attemptById(attemptId)
    if (!found?.record.items) return false
    const written = await this.writeItems(found, (items) => ({ ...items!,
      applied: [...new Set([...items!.applied, ...ids.filter((id) => items!.set.includes(id))])] }))
    return written.ok
  }

  /**
   * Per file, the applied ids over the union of the item sets of every attempt of any kind that names it: the plan rows'
   * count. An attempt that left the store after its retention leaves the count with it.
   */
  itemProgress(): { path: string; applied: number; total: number }[] {
    const files = new Map<string, { path: string; set: Set<string>; applied: Set<string> }>()
    for (const value of this.kinds.values())
      for (const attempt of value.store.current.attempts) {
        const items = attempt.items
        if (!items) continue
        const key = PathCompare.comparable(items.path)
        const file = files.get(key) ?? { path: items.path, set: new Set<string>(), applied: new Set<string>() }
        for (const id of items.set) file.set.add(id)
        for (const id of items.applied) file.applied.add(id)
        files.set(key, file)
      }
    return [...files.values()].map((file) => ({ path: file.path, total: file.set.size,
      applied: [...file.applied].filter((id) => file.set.has(id)).length }))
  }

  /**
   * Every attempt of any snap-in kind whose items name `path`, oldest first, with its live session record
   * and whether it still holds its items (`AttemptItemsRules.holds`).
   */
  attemptsOf(path: string): PlanFileAttempt[] {
    const file = PathCompare.comparable(path)
    const snapshot = this.options.ports.sessions.snapshot()
    const matched: PlanFileAttempt[] = []
    for (const [source, value] of this.kinds)
      for (const record of value.store.current.attempts) {
        if (record.items === undefined || PathCompare.comparable(record.items.path) !== file) continue
        const session = sessionOf(record, snapshot)
        matched.push({ source, record: structuredClone(record), session, holds: AttemptItemsRules.holds(record, session) })
      }
    return matched.sort((a, b) => a.record.createdAt - b.record.createdAt)
  }

  /**
   * Every attempt of snap-in `kind` whose `itemKey` matches, oldest first, with its live session record
   * and whether it still holds (`AttemptItemsRules.holds`).
   */
  attemptsOfItem(kind: string, itemKey: string): PlanFileAttempt[] {
    const value = this.kinds.get(kind)
    if (!value) return []
    const snapshot = this.options.ports.sessions.snapshot()
    return value.store.current.attempts
      .filter((record) => record.itemKey === itemKey)
      .map((record) => {
        const session = sessionOf(record, snapshot)
        return { source: kind, record: structuredClone(record), session, holds: AttemptItemsRules.holds(record, session) }
      })
      .sort((a, b) => a.record.createdAt - b.record.createdAt)
  }

  private attemptById(attemptId: string): { kind: string; record: AttemptRecord } | null {
    for (const [kind, value] of this.kinds) {
      const record = value.store.current.attempts.find((attempt) => attempt.attemptId === attemptId)
      if (record) return { kind, record }
    }
    return null
  }

  private async writeItems(found: { kind: string; record: AttemptRecord },
    change: (items: AttemptItems | undefined) => AttemptItems): Promise<SnapinResult<AttemptItems>> {
    const value = this.kinds.get(found.kind)!
    let written: AttemptItems | undefined
    const stored = await value.store.update((doc) => {
      const record = doc.attempts.find((attempt) => attempt.attemptId === found.record.attemptId)
      if (record) record.items = written = change(record.items)
      return doc
    })
    if (!stored || written === undefined) return { ok: false, code: 'kind-latched', detail: value.latch ?? 'The snap-in state could not be written' }
    value.sourceChanged = true
    this.options.onChanged(found.kind)
    return { ok: true, value: structuredClone(written) }
  }

  /** The newest attempt of any kind whose session this is. */
  private attemptOfSession(sessionId: string): { kind: string; record: AttemptRecord } | null {
    const snapshot = this.options.ports.sessions.snapshot()
    const session = snapshot.sessions.find((entry) => entry.sessionId === sessionId)
    for (const [kind, value] of this.kinds) {
      const record = value.store.current.attempts.filter((attempt) => attempt.sessionId === sessionId
        || (session?.callerOperationId !== undefined && attempt.attemptId === session.callerOperationId)).at(-1)
      if (record) return { kind, record }
    }
    return null
  }

  private attemptsWithSessions(): { record: AttemptRecord; session: ReturnType<typeof sessionOf> }[] {
    const snapshot = this.options.ports.sessions.snapshot()
    return [...this.kinds.values()].flatMap((value) => value.store.current.attempts)
      .map((record) => ({ record, session: sessionOf(record, snapshot) }))
  }

  /** The real path of an existing file inside a catalog project, or null. */
  private async catalogFile(path: string): Promise<string | null> {
    try {
      const real = await realpath(path)
      if (!(await stat(real)).isFile()) return null
      const projects = await this.options.ports.projects.projects()
      return projects.some((project) => PathCompare.isInside(project.projectPath, real)) ? real : null
    } catch { return null }
  }

  wake(): void {
    if (this.stopped) return
    if (this.ticking) {
      this.again = true
      return
    }
    const tick = () => this.tick()
    this.ticking = (this.options.perf ? this.options.perf.operation('snapins.tick', tick) : tick())
      .catch((error: unknown) => this.options.report(ErrorText.of(error))).finally(() => {
      this.ticking = null
      this.armTimer()
      if (this.again) {
        this.again = false
        this.wake()
      }
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.ticking) await this.within(this.ticking, 10_000)
    for (const value of this.kinds.values())
      for (const start of value.starts.splice(0)) start.done({ ok: false, detail: 'Snap-ins are stopping' })
    await Promise.all([...this.kinds.values()].map(async (value) => {
      if (!value.definition.stop) return
      try { await this.within(value.definition.stop(), 2_000) }
      catch (error) { this.options.report(`Snap-in ${value.definition.kind}: ${ErrorText.of(error)}`) }
    }))
  }

  private async within(work: Promise<void>, ms: number): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([work, new Promise<void>((resolve) => { timeout = setTimeout(resolve, ms) })])
    clearTimeout(timeout)
  }

  private async tick(): Promise<void> {
    for (const value of this.kinds.values()) for (const start of value.starts) start.due = true
    const guard = new TickGuard(new Map([...this.kinds].map(([kind, value]) => [kind, value.store])),
      (kind) => { void this.log(this.kinds.get(kind)!, 'State write refused; remaining work of this kind skipped', 'warn') })
    for (const [kind, value] of this.kinds) {
      try {
        const read = await value.store.read()
        if (!read.ok) {
          value.latch = read.latched
          continue
        }
        // Every session change wakes this tick and a source may read every catalog project, so a tick
        // lists only for queued work that has no listing made with the current settings (a restart, a
        // settings change). Otherwise only the `shared.refresh` the shown panel presses lists.
        if (value.relist) {
          value.relist = false
          await this.refresh(value, true)
        } else if (value.store.current.queue.length > 0 && value.listedValues !== JSON.stringify(this.values(kind)))
          await this.refresh(value)
      } catch (error) {
        guard.abort(kind)
        await this.log(value, ErrorText.of(error), 'error')
        this.options.report(`Snap-in ${kind}: ${ErrorText.of(error)}`)
      }
    }
    const snapshot = this.options.ports.sessions.snapshot()
    if (snapshot.reconciled) {
      for (const [kind, value] of this.kinds) {
        if (value.latch !== null) continue
        try {
          if (!value.ready) value.ready = await value.reconciler!.run(guard) && guard.open(kind)
          if (!value.ready) continue
          await value.launcher?.bindUnbound(guard)
          // A source press answered during this tick may have queued keys its earlier listing lacks.
          while (value.commands.length && guard.open(kind) && !this.stopped) {
            if (value.relist) {
              value.relist = false
              await this.refresh(value, true)
            }
            await this.applyCommand(value, value.commands.shift()!, guard)
          }
          await this.startNow(value, guard)
          if (guard.open(kind) && !this.stopped) await value.settler?.settle(guard)
        } catch (error) { guard.abort(kind); await this.failed(value, error) }
      }
      if (!this.stopped && [...this.kinds.values()].every((value) => value.ready && value.latch === null)
        && [...this.kinds.values()].some((value) => value.store.current.queue.length)) {
        try {
        const currentSnapshot = this.options.ports.sessions.snapshot()
        const input = currentSnapshot.reconciled ? await this.admissionInput(guard, currentSnapshot) : null
        const admission = input === null ? { grants: [], holds: [], dropped: [] }
          : this.options.perf ? this.options.perf.span('snapins.tick', () => admit(input)) : admit(input)
        for (const value of this.kinds.values()) value.holds.clear()
        for (const hold of admission.holds)
          for (const value of this.kinds.values())
            if (value.store.current.queue.some((entry) => entry.itemKey === hold.itemKey)) value.holds.set(hold.itemKey, hold.hold)
        for (const [kind, value] of this.kinds)
          if (guard.open(kind) && value.store.current.queue.some((entry) => admission.dropped.includes(entry.itemKey)))
            await guard.write(kind, (doc) => { doc.queue = doc.queue.filter((entry) => !admission.dropped.includes(entry.itemKey)); return doc })
        for (const grant of admission.grants) {
          if (this.stopped || !guard.open(grant.kind)) continue
          const value = this.kinds.get(grant.kind)!
          try { await value.launcher?.launch(grant, guard) }
          catch (error) { guard.abort(grant.kind); await this.failed(value, error) }
        }
        } catch (error) {
          for (const value of this.kinds.values())
            if (value.store.current.queue.length) await this.failed(value, error)
        }
      }
    }
    // A start the tick could not reach (latched, unreconciled, refused write) is answered, never left waiting.
    for (const value of this.kinds.values())
      for (const start of value.starts.filter((entry) => entry.due)) {
        value.starts.splice(value.starts.indexOf(start), 1)
        start.done({ ok: false, detail: value.latch ?? (value.ready ? 'The snap-in state could not be written' : 'Worker sessions are still being reconciled; try again') })
      }
    for (const [kind, value] of this.kinds) {
      const next = await this.compose(value, value.view?.revision ?? 0)
      const unchanged = () => JSON.stringify(next) === JSON.stringify(value.view)
      const sourceChanged = value.sourceChanged
      value.sourceChanged = false
      if (!sourceChanged && (this.options.perf ? this.options.perf.span('snapins.tick', unchanged) : unchanged())) continue
      next.revision += 1
      value.view = next
      this.options.onChanged(kind)
    }
  }

  /**
   * Explicit starts: relist, then launch each item outside admission. The limit counts the attempt
   * like any other, so queued items wait longer; the start itself never waits (D5).
   */
  private async startNow(value: KindRuntime, guard: TickGuard): Promise<void> {
    if (!value.starts.some((entry) => entry.due)) return
    const kind = value.definition.kind
    await this.refresh(value, true)
    while (value.starts.some((entry) => entry.due) && guard.open(kind) && !this.stopped) {
      const start = value.starts.find((entry) => entry.due)!
      value.starts.splice(value.starts.indexOf(start), 1)
      const item = value.items.find((entry) => entry.key === start.itemKey)
      const doc = value.store.current
      if (!item) { start.done({ ok: false, detail: value.listingError ?? 'The item is not listed' }); continue }
      if (item.hold || !item.selectable) { start.done({ ok: false, detail: item.hold ?? 'The item cannot be started' }); continue }
      if (doc.attempts.some((attempt) => attempt.itemKey === item.key && (isOpen(attempt) || attempt.phase === 'review'))) {
        start.done({ ok: false, detail: 'The item already has a running attempt' })
        continue
      }
      // A working copy takes one worker: the lease and foreign-session holds of admission apply, without waiting.
      const busy = item.mode === 'wc' ? await this.workingCopyBusy(item, guard) : null
      if (busy !== null) { start.done({ ok: false, detail: busy }); continue }
      const settings = this.options.settings()
      const agentId = settings.agents.find((agent) => settings.workerPrompts[agent]?.includes('{pass}')) ?? settings.agents[0] ?? 'claude'
      try {
        const outcome = await value.launcher!.launch({ kind, entry: { itemKey: item.key, addedAt: this.now() }, item, agentId }, guard, { startNow: true })
        switch (outcome.kind) {
          case 'started': start.done({ ok: true, attemptId: outcome.attemptId, sessionId: outcome.sessionId }); break
          case 'not-started': start.done({ ok: false, detail: outcome.detail }); break
          default: throw new Error(`Unknown launch outcome ${JSON.stringify(outcome satisfies never)}`)
        }
      } catch (error) {
        start.done({ ok: false, detail: ErrorText.of(error) })
        throw error
      }
    }
  }

  private async workingCopyBusy(item: SnapinItem, guard: TickGuard): Promise<string | null> {
    const holder = [...this.kinds.values()].flatMap((value) => value.store.current.attempts)
      .find((attempt) => attempt.leaseHeld && pathsConflict(attempt.projectDirectory, item.projectDirectory))
    if (holder) return `working copy busy: ${holder.title} holds it (attempt ${holder.attemptId.slice(0, 8)})`
    const { foreign } = await this.admissionInput(guard, this.options.ports.sessions.snapshot())
    const session = foreign.find((entry) => entry.sessionId !== item.excludeSession && pathsConflict(entry.directory, item.projectDirectory))
    return session ? `session ${session.title} works here` : null
  }

  private async refresh(value: KindRuntime, force = false): Promise<void> {
    if (!force && value.listingAt !== null && this.now() - value.listingAt < 10_000) return
    value.listingAt = this.now()
    try {
      const values = structuredClone(this.values(value.definition.kind))
      const answer = await value.definition.list(this.context(value), values)
      if (answer.ok) {
        value.items = await Promise.all(answer.items.map(async (item) => ({ ...item,
          projectDirectory: item.projectDirectory === '' && item.hold && !item.selectable
            ? '' : await realpath(item.projectDirectory) })))
        value.listedValues = JSON.stringify(values)
        value.listingError = null
      } else value.listingError = answer.detail
    } catch (error) {
      value.listingError = ErrorText.of(error)
      await this.log(value, value.listingError, 'error')
      this.options.report(`Snap-in ${value.definition.kind}: ${value.listingError}`)
    }
  }

  private async openWorker(value: KindRuntime, itemKey: string, actionId: string): Promise<SnapinResult<{ accepted: true }>> {
    const attempt = actionId === 'shared.openHolder' ? holderOf(value.store.current, itemKey) : newestOf(value.store.current, itemKey)
    const session = attempt && sessionOf(attempt, this.options.ports.sessions.snapshot())
    if (!session) return { ok: false, code: 'no-session', detail: 'No worker session is available' }
    try {
      const result = await this.options.ports.sessions.openTerminal(session.sessionId)
      if (result === 'ok') return { ok: true, value: { accepted: true } }
      else if (result === 'missing-session') return { ok: false, code: 'no-session', detail: 'No worker session is available' }
      else return { ok: false, code: 'tab-unavailable', detail: result.error }
    } catch (error) { return { ok: false, code: 'tab-unavailable', detail: ErrorText.of(error) } }
  }

  private async applyCommand(value: KindRuntime, command: { actionId: string; itemKeys: string[] }, guard: TickGuard): Promise<void> {
    const { actionId, itemKeys } = command
    const kind = value.definition.kind
    const refusal = this.eligibility(value, actionId, itemKeys)
    if (refusal && !refusal.ok) { await this.log(value, refusal.detail, 'warn'); return }
    if (actionId === 'shared.refresh') await this.refresh(value)
    if (this.stopped || !guard.open(kind)) return
    await guard.write(kind, (doc) => {
      if (actionId === 'shared.release') {
        const newest = newestOf(doc, itemKeys[0]!)
        const holder = holderOf(doc, itemKeys[0]!)
        if (newest && (isOpen(newest) || newest.phase === 'review')) endAttempt(doc, newest, 'released', this.now())
        if (holder) {
          holder.leaseHeld = false
          // A release of an ended WC attempt ends nothing, but its work reaches no commit either.
          if (holder.items) holder.items.delivered = []
          for (const entry of doc.queue)
            if (entry.inheritsLeaseFrom === holder.attemptId) delete entry.inheritsLeaseFrom
        }
      } else if (actionId === 'shared.restart') {
        const newest = newestOf(doc, itemKeys[0]!)!
        const holder = holderOf(doc, itemKeys[0]!)
        if (newest.phase === 'review') endAttempt(doc, newest, 'superseded', this.now())
        doc.queue.push({ itemKey: newest.itemKey, addedAt: this.now(), priorAttemptId: newest.attemptId,
          ...(holder ? { inheritsLeaseFrom: holder.attemptId } : {}) })
      } else if (actionId === 'shared.solveSelected' || actionId === 'shared.solveAll') {
        const items = actionId === 'shared.solveAll' ? value.definition.solveAllOrder(value.items)
          : itemKeys.flatMap((key) => {
            const item = value.items.find((entry) => entry.key === key)
            if (!item) void this.log(value, `Skipped ${key}: not listed`, 'warn')
            return item ? [item] : []
          })
        for (const item of items) {
          if (item.hold || !item.selectable || doc.queue.some((entry) => entry.itemKey === item.key)
            || doc.attempts.some((a) => a.itemKey === item.key && (isOpen(a) || a.phase === 'review' || a.phase === 'completed'))) {
            void this.log(value, `Skipped ${item.title}: held, queued, already running or completed`)
            continue
          }
          doc.queue.push({ itemKey: item.key, addedAt: this.now() })
        }
      } else if (actionId === 'shared.pause') doc.paused = true
      else if (actionId === 'shared.resume') doc.paused = false
      else if (actionId === 'shared.dequeue') doc.queue = doc.queue.filter((entry) => !itemKeys.includes(entry.itemKey))
      else if (actionId === 'shared.startAnyway' || actionId === 'shared.approveSetup') {
        const entry = doc.queue.find((item) => item.itemKey === itemKeys[0])
        if (entry && actionId === 'shared.startAnyway') entry.startAnyway = true
        else if (entry?.setupAgreement && actionId === 'shared.approveSetup') entry.acknowledgeSetup = entry.setupAgreement.hash
      } else if (actionId !== 'shared.refresh' && actionId.startsWith('shared.')) throw new Error(`Unknown shared action ${actionId}`)
      return doc
    })
  }

  private eligibility(value: KindRuntime, actionId: string, itemKeys: string[]): SnapinResult<{ accepted: true }> | null {
    if (actionId !== 'shared.release' && actionId !== 'shared.restart') return null
    const doc = value.store.current
    const newest = newestOf(doc, itemKeys[0]!)
    const holder = holderOf(doc, itemKeys[0]!)
    if (actionId === 'shared.restart') {
      if (!newest || doc.attempts.some((attempt) => attempt.itemKey === itemKeys[0] && attempt.phase === 'completed')
        || !value.items.some((item) => item.key === itemKeys[0]) || doc.queue.some((entry) => entry.itemKey === itemKeys[0])
        || !(newest.phase === 'ended' || (newest.phase === 'review' && newest.attention === 'not-published')))
        return { ok: false, code: 'invalid-items', detail: 'Restart requires a listed item with an ended or unpublished attempt' }
    } else if (actionId === 'shared.release') {
      if (!holder && (!newest || (!isOpen(newest) && newest.phase !== 'review')))
        return { ok: false, code: 'invalid-items', detail: 'Release no longer applies to this item' }
      for (const attempt of [newest && (isOpen(newest) || newest.phase === 'review') ? newest : undefined, holder]) {
        if (!attempt) continue
        const session = sessionOf(attempt, this.options.ports.sessions.snapshot())
        if (session?.life === 'starting' || session?.life === 'live')
          return { ok: false, code: 'session-live', detail: `Close the worker session of attempt ${attempt.attemptId.slice(0, 8)} first` }
      }
    } else throw new Error(`Unknown eligibility action ${actionId}`)
    return null
  }

  private async admissionInput(guard: TickGuard, snapshot: SessionsSnapshot): Promise<AdmissionInput> {
    const settings = this.options.settings()
    const attempts = [...this.kinds.values()].flatMap((value) => value.store.current.attempts)
    const foreign = await Promise.all(snapshot.sessions.filter((session) => (session.life === 'starting' || session.life === 'live') && !session.script
      && !attempts.some((a) => a.sessionId === session.sessionId || a.attemptId === session.callerOperationId))
      .map(async (session) => { const directory = SessionWorkingDirectory.of(session)
        return directory ? { sessionId: session.sessionId, title: session.title, directory: await realpath(directory) } : null }))
    return { limit: settings.limit, agents: settings.agents.filter((agent) => settings.workerPrompts[agent]?.trim()
      && settings.workerPrompts[agent]?.includes('{pass}')),
      kinds: [...this.kinds].map(([kind, value]) => ({ kind, paused: value.store.current.paused,
        listingAvailable: guard.open(kind) && value.listingError === null && value.listedValues === JSON.stringify(this.values(kind)),
        queue: value.store.current.queue.map((entry) => ({ entry, item: value.items.find((item) => item.key === entry.itemKey) ?? null })),
        attempts: value.store.current.attempts.map((record) => { const session = sessionOf(record, snapshot)
          return { record, life: session?.life ?? 'missing', setupRunning: setupRunning(session) } }),
      })), foreign: foreign.filter((session): session is NonNullable<typeof session> => session !== null),
    }
  }

  private async failed(value: KindRuntime, error: unknown): Promise<void> {
    await this.log(value, ErrorText.of(error), 'error')
    this.options.report(`Snap-in ${value.definition.kind}: ${ErrorText.of(error)}`)
  }

  private values(kind: string) { return this.options.settings().kinds[kind] ?? {} }
  private context(value: KindRuntime): SnapinContext {
    return { ...this.options.ports, now: this.now, log: (text) => { void this.log(value, text) },
      changed: () => {
        value.sourceChanged = true
        if (!this.ticking) this.wake()
      },
      invalidate: () => {
        value.relist = true
        this.wake()
      },
      startNow: (itemKey) => new Promise<StartNowAnswer>((done) => {
        if (this.stopped) return done({ ok: false, detail: 'Snap-ins are stopping' })
        value.starts.push({ itemKey, due: false, done })
        this.wake()
      }),
      items: () => this.composeView(value, 0).sections.flatMap((section) => section.kind === 'items'
        ? section.groups.flatMap((group) => group.items) : []),
      itemHolder: (path, ids) => {
        const holder = AttemptItemsRules.holderOf(this.attemptsWithSessions(), path, ids, null)
        return holder ? { title: holder.record.title, sessionId: holder.record.sessionId ?? null, ids: holder.ids } : null
      },
      numberHolder: (path, number) => {
        const file = PathCompare.comparable(path)
        for (const { record, session } of this.attemptsWithSessions()) {
          const itemPath = record.items?.path ?? session?.source?.path
          if (itemPath === undefined || PathCompare.comparable(itemPath) !== file) continue
          if (!AttemptItemsRules.holds(record, session)) continue
          const title = session?.title ?? record.title
          const parts = SessionTitle.partsOf(title)
          if (parts.reference === number || parts.number === number)
            return { title, sessionId: session?.sessionId ?? record.sessionId ?? null }
        }
        return null
      } }
  }
  private log(value: KindRuntime, text: string, level: 'info' | 'warn' | 'error' = 'info'): Promise<void> {
    value.pendingLogs = value.log.append({ at: this.now(), level, text })
    return value.pendingLogs
  }
  private state(value: KindRuntime): SnapinKindState {
    if (!value.ready && value.latch === null) return 'reconciling'
    if (value.latch !== null || value.listingError !== null) return 'unavailable'
    const settings = this.options.settings()
    if (!settings.agents.some((agent) => settings.workerPrompts[agent]?.trim() && settings.workerPrompts[agent]?.includes('{pass}'))) return 'unconfigured'
    if (value.store.current.paused) return 'paused'
    if (value.store.current.queue.length || value.store.current.attempts.some((a) => a.phase !== 'ended' && a.phase !== 'completed')) return 'running'
    return 'idle'
  }

  private async compose(value: KindRuntime, revision: number): Promise<SnapinView> {
    await value.pendingLogs
    const view = this.options.perf ? this.options.perf.span('snapins.tick', () => this.composeView(value, revision)) : this.composeView(value, revision)
    view.sections.push({ kind: 'log', lines: await value.log.read() })
    return view
  }

  private composeView(value: KindRuntime, revision: number): SnapinView {
    const groups: Extract<SnapinView['sections'][number], { kind: 'items' }>['groups'] = []
    const byDirectory = new Map<string, (typeof groups)[number]>()
    const doc = value.store.current
    const listed = new Set(value.items.map((item) => item.key))
    const items = [...value.items]
    for (const attempt of doc.attempts) {
      if (items.some((item) => item.key === attempt.itemKey)) continue
      const newest = newestOf(doc, attempt.itemKey)!
      if (!isOpen(newest) && newest.phase !== 'review' && !holderOf(doc, newest.itemKey)
        && this.now() - (newest.completedAt ?? newest.endedAt ?? newest.createdAt) > 86_400_000) continue
      items.push({ key: newest.itemKey, title: newest.title, group: newest.group, mode: newest.mode,
        projectDirectory: newest.projectDirectory, selectable: false, actions: [], payload: {} })
    }
    const counts: SnapinView['counts'] = {}
    for (const item of items) {
      const directory = item.projectDirectory === '' ? '' : PathCompare.comparable(item.projectDirectory)
      let group = byDirectory.get(directory)
      if (!group) {
        group = { title: item.group, mode: item.mode, items: [] }
        groups.push(group)
        byDirectory.set(directory, group)
      }
      if (group.mode !== item.mode) delete group.mode
      const attempt = newestOf(doc, item.key)
      const completed = doc.attempts.some((attempt) => attempt.itemKey === item.key && attempt.phase === 'completed')
      const holder = holderOf(doc, item.key)
      const entry = doc.queue.find((entry) => entry.itemKey === item.key)
      let hold = entry?.setupAgreement && entry.acknowledgeSetup !== entry.setupAgreement.hash
        ? `Worktree commands need approval\n${entry.setupAgreement.commands.join('\n')}` : value.holds.get(item.key) ?? item.hold
      if (holder && holder.attemptId !== attempt?.attemptId)
        hold = [hold, `WC lease held by attempt ${holder.attemptId.slice(0, 8)}`].filter(Boolean).join('\n')
      if (attempt?.attention) hold = [hold, attempt.attention].filter(Boolean).join('\n')
      const state = entry ? hold ? 'held' : 'queued' : attempt?.phase ?? (hold ? 'held' : 'ready')
      const label = state === 'review' ? 'waits for review' : state === 'completed' ? 'done'
        : state === 'ended' && (attempt?.endedReason === 'never-created' || attempt?.endedReason?.startsWith('create-refused:'))
          ? 'launch failed' : state
      const actions = [...item.actions]
      if (entry) {
        actions.push(this.action('dequeue', 'Dequeue', 'item'))
        if (hold?.startsWith('session ')) actions.push(this.action('startAnyway', 'Start anyway', 'item'))
        if (entry.setupAgreement) actions.push(this.action('approveSetup', 'Approve and start', 'item'))
      }
      if (attempt) actions.push(this.action('openWorker', 'Open worker', 'item'))
      if (holder || (attempt && (isOpen(attempt) || attempt.phase === 'review')))
        actions.push(this.action('release', 'Release', 'item'))
      if (holder?.sessionId && holder.attemptId !== attempt?.attemptId) actions.push(this.action('openHolder', 'Open lease holder', 'item'))
      if (listed.has(item.key) && !completed && !entry && attempt && (attempt.phase === 'ended' || (attempt.phase === 'review' && attempt.attention === 'not-published')))
        actions.push(this.action('restart', 'Restart', 'item'))
      if (state !== 'ready') counts[state as keyof typeof counts] = (counts[state as keyof typeof counts] ?? 0) + 1
      const detail = attempt?.outcome?.detail.split('\n')[0]
      group.items.push({ key: item.key, title: item.title, state: label, mode: item.mode,
        tone: state === 'completed' ? 'done' : hold || state === 'review' || state === 'blocked' ? 'attention'
          : state === 'working' || state === 'pending' ? 'active' : 'neutral', hold,
        sessionId: attempt?.sessionId, selectable: listed.has(item.key) && item.selectable && !completed, actions,
        ...(item.scope === undefined ? {} : { scope: item.scope }), phase: state,
        ...(detail ? { detail } : {}), ...(attempt ? { attemptId: attempt.attemptId } : {}),
        ...(attempt?.endedReason === undefined ? {} : { endedReason: attempt.endedReason }) })
    }
    const state = this.state(value)
    const sections: SnapinView['sections'] = []
    const problem = value.latch ?? value.listingError
    if (problem !== null) sections.push({ kind: 'notice', tone: 'warning', text: problem })
    if (state === 'unconfigured') sections.push({ kind: 'notice', tone: 'info', text: 'No worker configured: Settings → Snap-ins' })
    if (state === 'reconciling') sections.push({ kind: 'notice', tone: 'info', text: 'Reconciling worker sessions' })
    sections.push({ kind: 'items', groups, actions: [this.action('solveSelected', 'Solve selected', 'selection'),
      this.action('solveAll', 'Solve all', 'kind'), this.action(doc.paused ? 'resume' : 'pause', doc.paused ? 'Resume' : 'Pause', 'kind'),
      this.action('refresh', 'Refresh', 'kind')] })
    return { kind: value.definition.kind, title: value.definition.title, revision, state,
      counts, sections }
  }

  private action(id: string, label: string, scope: SnapinAction['scope']): SnapinAction {
    return { id: `shared.${id}`, label, scope, tone: id.startsWith('solve') ? 'primary' : 'secondary' }
  }

  private armTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.stopped || ![...this.kinds.values()].some((value) => !value.ready || value.commands.length || value.launcher?.hasUnbound
      || value.store.current.queue.length || value.store.current.attempts.some((a) => a.presentationRetryAt !== undefined
        || (a.phase === 'completed' && a.resultsSettled !== true) || (a.phase !== 'completed' && a.phase !== 'ended')))) return
    this.timer = setTimeout(() => { this.timer = null; this.wake() }, 10_000)
    this.timer.unref()
  }
}

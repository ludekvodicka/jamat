import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { AgentTaskPty, type AgentTaskPtySpec } from '../../agentTasks/agentTaskPty'
import { AgentSettings } from '../../clientApi/agentSettings'
import type { SessionCreated, SessionsOpResult } from '../../sessionManager/sessionManagerApi.types'
import { ErrorText } from '../../shared/errorText'
import type { CommitAction } from '../../versioning/commitActions'
import type { SnapinKindValues, SnapinsSettings } from '../snapinsApi.types'
import type { Presentation } from './presentation'
import type { Grant } from './admission'
import { endAttempt, sessionOf } from './attemptState'
import { PassInbox } from './passInbox'
import type { LaunchSpec, QueueEntry, SnapinContext, SnapinDefinition, SnapinStateDocument } from './snapinContract'
import type { SnapinStore } from './snapinStore'
import type { TickGuard } from './tickGuard'

type CreateAnswer = SessionsOpResult<SessionCreated> | 'rejected'
/** What one launch did: a started attempt (bound to its session once the create answered), or why none started. */
export type LaunchOutcome = { kind: 'started'; attemptId: string; sessionId: string | null } | { kind: 'not-started'; detail: string }
export interface PassLauncherOptions {
  definition: SnapinDefinition
  store: SnapinStore
  context: SnapinContext
  directory: string
  settings(): SnapinsSettings
  agentLanguage?(): string | undefined
  values(): SnapinKindValues
  stopped(): boolean
  hold(itemKey: string, text: string): void
  /** Marks the listed item held until the next listing; the source refused it at launch. */
  refuse(itemKey: string, text: string): void
  presentation?: Presentation
}

export class PassLauncher {
  private readonly options: PassLauncherOptions
  private readonly unboundAnswers: Map<string, { answer: CreateAnswer; entry: QueueEntry }>
  /** Finish actions of attempts whose session id the launch did not learn; seeded when a later tick binds it. */
  private readonly unseeded: Map<string, readonly CommitAction[]>

  constructor(options: PassLauncherOptions) { this.options = options; this.unboundAnswers = new Map(); this.unseeded = new Map() }
  get hasUnbound(): boolean { return this.unboundAnswers.size > 0 }

  async bindUnbound(guard: TickGuard): Promise<void> {
    const { definition, store, context } = this.options
    for (const [attemptId, { answer, entry }] of this.unboundAnswers) {
      if (!guard.open(definition.kind)) return
      if (await guard.write(definition.kind, (doc) => this.bind(doc, attemptId, answer, entry))) this.unboundAnswers.delete(attemptId)
    }
    for (const attempt of store.current.attempts) {
      if (!guard.open(definition.kind)) return
      if (!attempt.createUndecided) continue
      const session = sessionOf(attempt, context.sessions.snapshot())
      if (session) await guard.write(definition.kind, (doc) => {
        const current = doc.attempts.find((a) => a.attemptId === attempt.attemptId)!
        if (current.sessionId !== session.sessionId) delete current.presentedPhase
        current.sessionId = session.sessionId
        delete current.createUndecided
        return doc
      })
    }
    for (const [attemptId, actions] of this.unseeded) {
      const attempt = store.current.attempts.find((a) => a.attemptId === attemptId)
      if (attempt?.sessionId !== undefined) await this.seed(attemptId, attempt.sessionId, actions)
      else if (attempt !== undefined && attempt.phase !== 'ended') continue
      this.unseeded.delete(attemptId)
    }
  }

  /**
   * `startNow` is an explicit start outside admission: no worker template is required up front, because
   * its source names the prompt and the agent; a refusal is answered rather than held on the item.
   */
  async launch(grant: Grant, guard: TickGuard, options: { startNow?: true } = {}): Promise<LaunchOutcome> {
    const { definition, context, store, stopped } = this.options
    const stopping: LaunchOutcome = { kind: 'not-started', detail: 'Snap-ins are stopping' }
    const granted = this.options.settings().workerPrompts[grant.agentId]
    const agentLanguage = this.options.agentLanguage?.()
    if (!options.startNow && !PassLauncher.usable(granted)) {
      this.options.hold(grant.item.key, 'No worker configured: Settings → Snap-ins')
      return { kind: 'not-started', detail: 'No worker configured: Settings → Snap-ins' }
    }
    const values = structuredClone(this.options.values())
    const attemptId = randomUUID()
    const spec = await definition.launchSpec(context, values, grant.item, attemptId)
    if (stopped() || !guard.open(grant.kind)) return stopping
    if (JSON.stringify(values) !== JSON.stringify(this.options.values())) {
      this.options.hold(grant.item.key, 'Settings changed; waiting for a fresh listing')
      return { kind: 'not-started', detail: 'Settings changed; waiting for a fresh listing' }
    }
    if ('hold' in spec) return this.refused(grant, guard, spec.hold)
    const agentId = spec.task?.agent?.agentId ?? grant.agentId
    // The template captured before the source ran, so a settings save meanwhile cannot take it away.
    const template = spec.promptTemplate ?? (agentId === grant.agentId && granted !== undefined ? granted : this.options.settings().workerPrompts[agentId])
    if (!PassLauncher.usable(template)) return this.refused(grant, guard, `No worker configured for ${agentId}: Settings → Snap-ins`)
    const inboxDirectory = join(this.options.directory, 'passes', attemptId)
    // Checked before the inbox and the pending attempt, so a refused spec leaves no inbox, attempt or lease (V15).
    const pty = AgentTaskPty.createSpecOf(PassLauncher.taskOf(grant, spec, resolve(inboxDirectory), template, agentLanguage), spec.directory)
    if (!pty.ok) return this.refused(grant, guard, pty.detail)
    const projectDirectory = await realpath(grant.item.projectDirectory)
    if (stopped() || !guard.open(grant.kind)) return stopping
    await PassInbox.create(inboxDirectory, {
      schema: 1, attemptId, kind: grant.kind, mode: grant.item.mode, projectDirectory,
      priorAttemptId: grant.entry.priorAttemptId ?? null, work: spec.work,
    })
    if (stopped() || !guard.open(grant.kind)) return stopping
    if (JSON.stringify(values) !== JSON.stringify(this.options.values())) {
      this.options.hold(grant.item.key, 'Settings changed; waiting for a fresh listing')
      return { kind: 'not-started', detail: 'Settings changed; waiting for a fresh listing' }
    }
    if (!await guard.write(grant.kind, (doc) => {
      const holder = grant.item.mode === 'wc' ? doc.attempts.find((a) => a.attemptId === grant.entry.inheritsLeaseFrom && a.leaseHeld) : undefined
      if (holder) holder.leaseHeld = false
      doc.attempts.push({ attemptId, itemKey: grant.item.key, title: grant.item.title, group: grant.item.group,
        mode: grant.item.mode, projectDirectory, agentId, phase: 'pending', createdAt: context.now(),
        appliedThrough: 0, leaseHeld: grant.item.mode === 'wc', ...(holder ? { leaseFrom: holder.attemptId } : {}),
        ...(spec.items ? { items: { path: spec.items.path, set: [...spec.items.set], delivered: [], applied: [] } } : {}) })
      doc.queue = doc.queue.filter((entry) => entry.itemKey !== grant.item.key)
      return doc
    })) return { kind: 'not-started', detail: 'The snap-in state could not be written' }
    if (stopped()) return { kind: 'started', attemptId, sessionId: null }
    let answer: CreateAnswer
    try {
      answer = await context.sessions.createSession({ ...pty.value, ...spec.session, number: spec.number, color: definition.colour,
        ...(grant.item.mode === 'wt' ? { worktree: { slug: spec.worktreeSlug!, tag: attemptId } } : {}),
        ...(grant.entry.acknowledgeSetup ? { acknowledgeSetup: grant.entry.acknowledgeSetup } : {}),
      }, { callerOperationId: attemptId })
    } catch { answer = 'rejected' }
    if (!await guard.write(grant.kind, (doc) => this.bind(doc, attemptId, answer, grant.entry))) {
      this.unboundAnswers.set(attemptId, { answer, entry: grant.entry })
      if (spec.finishActions?.length) this.unseeded.set(attemptId, spec.finishActions)
      return { kind: 'started', attemptId, sessionId: null }
    }
    const stored = store.current.attempts.find((a) => a.attemptId === attemptId)!
    if (spec.finishActions?.length)
      if (stored.sessionId) await this.seed(attemptId, stored.sessionId, spec.finishActions)
      else if (stored.phase !== 'ended') this.unseeded.set(attemptId, spec.finishActions)
    if (stored.sessionId && !stopped() && guard.open(grant.kind))
      await this.options.presentation?.apply(grant.kind, stored, guard)
    if (stored.phase === 'ended') return { kind: 'not-started', detail: `The session was not created: ${stored.endedReason ?? 'refused'}` }
    return { kind: 'started', attemptId, sessionId: stored.sessionId ?? null }
  }

  /** A seed that fails leaves the session without those actions; the worker or the person can still propose them. */
  private async seed(attemptId: string, sessionId: string, actions: readonly CommitAction[]): Promise<void> {
    const seeded = await this.options.context.sessions.seedCommitActions(sessionId, actions)
      .catch((error: unknown) => ({ ok: false as const, detail: ErrorText.of(error) }))
    if (!seeded.ok) this.options.context.log(`Attempt ${attemptId}: the Finish actions were not seeded: ${seeded.detail}`)
  }

  private static usable(template: string | undefined): template is string { return !!template?.trim() && template.includes('{pass}') }

  static prompt(template: string, directory: string, agentLanguage?: string): string {
    return AgentSettings.appendLanguage(template.replaceAll('{pass}', `"${directory}"`), agentLanguage, ' ')
  }

  /**
   * The worker as an agent task spec (D19): a new conversation on the granted agent and its default
   * account, the one-line prompt naming the pass inbox, no parent session, and what the source asks
   * beyond that, which the terminal refuses.
   */
  static taskOf(
    grant: Grant,
    spec: LaunchSpec,
    inboxDirectory: string,
    template: string,
    agentLanguage?: string,
  ): AgentTaskPtySpec {
    return {
      kind: 'snapin-worker', title: spec.title, agent: { agentId: grant.agentId }, conversation: { mode: 'new' },
      cwd: grant.item.projectDirectory, readableDirs: [],
      prompt: PassLauncher.prompt(spec.promptTemplate ?? template, inboxDirectory, agentLanguage),
      questions: false, tools: [], policy: AgentTaskPty.policyConst, result: null, input: 'trusted',
      link: { parentSessionId: null, terminal: {} },
      ...spec.task,
    }
  }

  /**
   * Dequeued rather than kept: a queued item is granted again on every tick, and a source checks its
   * precondition (svn for review todos) in `launchSpec`, so a kept refusal would repeat that check.
   */
  private async refused(grant: Grant, guard: TickGuard, text: string): Promise<LaunchOutcome> {
    if (!await guard.write(grant.kind, (doc) => { doc.queue = doc.queue.filter((entry) => entry.itemKey !== grant.item.key); return doc }))
      return { kind: 'not-started', detail: text }
    this.options.refuse(grant.item.key, text)
    this.options.context.log(`Skipped ${grant.item.title}: ${text}`)
    return { kind: 'not-started', detail: text }
  }

  private bind(doc: SnapinStateDocument, attemptId: string, answer: CreateAnswer, entry: QueueEntry): SnapinStateDocument {
    const attempt = doc.attempts.find((a) => a.attemptId === attemptId)!
    if (answer === 'rejected') attempt.createUndecided = true
    else if (answer.ok) attempt.sessionId = answer.value.sessionId
    else if (answer.recordedSessionId) attempt.sessionId = answer.recordedSessionId
    else {
      endAttempt(doc, attempt, `create-refused:${answer.code}`, this.options.context.now())
      this.options.context.log(`Attempt ${attemptId}: create-refused:${answer.code}: ${answer.detail}`)
      if (answer.code === 'setup-not-acknowledged' && answer.setup) {
        const retry: QueueEntry = { ...entry, setupAgreement: { hash: answer.setup.hash, commands: [...answer.setup.commands] } }
        delete retry.acknowledgeSetup
        doc.queue.unshift(retry)
      }
    }
    return doc
  }
}

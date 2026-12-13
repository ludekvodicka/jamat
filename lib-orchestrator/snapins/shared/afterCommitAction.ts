import { dirname } from 'node:path'

import type { CommandInvocation, CommandOutcome } from '../../shared/commandInvoker.types'
import { PathCompare } from '../../shared/pathCompare'
import type { CommitAction, CommitActionChoice, CommitActionHandler } from '../../versioning/commitActions'
import type { AttemptItems } from '../snapinsApi.types'

/** The source kinds whose after-commit command Settings holds. */
export type AfterCommitSource = 'plan' | 'task' | 'ticket'
interface AfterCommitPayload { attempt: string; source: AfterCommitSource }
export interface AfterCommitActionDeps {
  /** The items of an attempt of any snap-in kind; null when it has none or is gone. */
  items(attemptId: string): AttemptItems | null
  /** Adds ids to the attempt's applied items. */
  markApplied(attemptId: string, ids: readonly string[]): Promise<boolean>
  /** The argv template of a source kind; `[]` when the person set none. */
  commandOf(source: AfterCommitSource): readonly string[]
  invoke(invocation: CommandInvocation): Promise<CommandOutcome>
}

/**
 * The commit action `afterCommit.command`: after a proven commit it runs the person's command of the session's source kind
 * with the items left checked, without a shell, then records them applied. Finish lists the stored items as its choices,
 * the delivered ones checked. Runs of one file go one after the other, so two commands never write one plan at once.
 */
export class AfterCommitAction implements CommitActionHandler {
  static readonly kindConst = 'afterCommit.command'
  private static readonly timeoutMsConst = 120_000
  private static readonly tailConst = 2_000
  private static readonly sourcesConst: readonly AfterCommitSource[] = ['plan', 'task', 'ticket']
  readonly kind: string
  private readonly deps: AfterCommitActionDeps
  private readonly queues: Map<string, Promise<unknown>>

  constructor(deps: AfterCommitActionDeps) {
    this.kind = AfterCommitAction.kindConst
    this.deps = deps
    this.queues = new Map()
  }

  /** The action a launch seeds: the attempt and its source kind. */
  static seedOf(attemptId: string, source: AfterCommitSource): CommitAction {
    return { id: 'apply-items', kind: AfterCommitAction.kindConst, title: 'Apply items', payload: { attempt: attemptId, source } }
  }

  validate(payload: unknown): string | null {
    const parsed = AfterCommitAction.parse(payload)
    return typeof parsed === 'string' ? parsed : null
  }

  async choices(payload: Record<string, unknown>): Promise<CommitActionChoice[]> {
    const parsed = AfterCommitAction.parse(payload)
    if (typeof parsed === 'string') return []
    const items = this.deps.items(parsed.attempt)
    if (!items) return []
    return items.set.filter((id) => !items.applied.includes(id)).map((id) => ({ id, label: id, checked: items.delivered.includes(id) }))
  }

  async run(payload: Record<string, unknown>, committed: { root: string; revisions: readonly string[]; chosen?: readonly string[] }, signal: AbortSignal)
    : Promise<{ ok: true } | { ok: false; detail: string }> {
    const parsed = AfterCommitAction.parse(payload)
    if (typeof parsed === 'string') return { ok: false, detail: parsed }
    const items = this.deps.items(parsed.attempt)
    const ids = (committed.chosen ?? []).filter((id) => items?.set.includes(id))
    if (!items || ids.length === 0) return { ok: true }
    const template = this.deps.commandOf(parsed.source)
    if (template.length === 0) return { ok: false, detail: `no after-commit command for ${parsed.source}; ${ids.join(', ')} not applied` }
    const argv = template.map((part) => part.replaceAll('{path}', items.path).replaceAll('{items}', ids.join(','))
      .replaceAll('{revision}', committed.revisions.join(',')))
    return this.serial(PathCompare.comparable(items.path), async () => {
      const outcome = await this.deps.invoke({ command: argv[0]!, args: argv.slice(1), cwd: dirname(items.path), env: process.env,
        timeoutMs: AfterCommitAction.timeoutMsConst, signal, retain: { tailBytes: AfterCommitAction.tailConst } })
      if (outcome.failure !== null || outcome.code !== 0) {
        const text = [outcome.stderr.trim(), outcome.stdout.trim(), outcome.failure ?? ''].filter(Boolean).join('\n')
        return { ok: false as const, detail: `exit ${outcome.code}${text ? `: ${text.slice(-AfterCommitAction.tailConst)}` : ''}` }
      }
      if (!await this.deps.markApplied(parsed.attempt, ids)) return { ok: false as const, detail: `${ids.join(', ')} ran but could not be recorded applied` }
      return { ok: true as const }
    })
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.queues.set(key, next)
    void next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key) }).catch(() => undefined)
    return next
  }

  private static parse(payload: unknown): AfterCommitPayload | string {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return 'the payload must be an object'
    const { attempt, source } = payload as Record<string, unknown>
    if (typeof attempt !== 'string' || !attempt) return 'the payload needs an attempt id'
    if (!AfterCommitAction.sourcesConst.includes(source as AfterCommitSource)) return 'the payload source must be plan, task or ticket'
    return { attempt, source: source as AfterCommitSource }
  }
}

import type { WorkerHandoff } from '../../worktrees/worktreeContracts'
export type { WorkerHandoff }
import { randomUUID } from 'node:crypto'
import type { SessionRecord } from '../records/sessionRecord.types'
import type { SessionRecordsStore } from '../records/sessionRecordsStore'
import type { NotifySource, PendingNotify } from './sessionNotifier'
import { ErrorText } from '../../shared/errorText'
import { relative } from 'node:path'
import type { WorktreeRepositoryReview } from '../../worktrees/worktreeState'

export class WorkerHandoffs implements NotifySource {
  /**
   * Every Jamat CLI command a handoff asks the worker to run, as the words its line starts with. The
   * worker's launch allows exactly these lines, so a handoff names no other command (UA1-J14R-2).
   */
  private static readonly commandsConst = {
    worktree: ['sessions', 'worktree', '--self'],
    conflicts: ['sessions', 'conflicts', '--self'],
    settle: ['sessions', 'resolve-conflict', '--self'],
    propose: ['commit', 'propose', '--self', '--message-file'],
  } as const satisfies Record<string, readonly string[]>

  private readonly records: () => Pick<SessionRecordsStore, 'list' | 'get' | 'update'> | null
  /**
   * The exact line the worker runs one Jamat CLI command with (`lineOf`), in its own shell and with
   * its own `--self`. A brief that only names a command leaves a worker that cannot find it (UA1-J14-3).
   */
  private readonly cli: (record: SessionRecord, args: readonly string[]) => string

  constructor(records: WorkerHandoffs['records'], cli: WorkerHandoffs['cli']) {
    this.records = records
    this.cli = cli
  }

  async enqueue(sessionId: string, key: string, text: string): Promise<void> {
    const records = this.records()
    if (records === null) throw new Error('Worker records are unavailable')
    if (records.get(sessionId)?.worktreeLifecycle?.handoff?.key === key) return
    if (!await records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state === undefined) return null
      if (state.handoff?.key === key) return record
      return { ...record, worktreeLifecycle: { ...state, handoff: { id: randomUUID(), key, text, at: Date.now(), attempts: 0, state: 'pending' } } }
    })) throw new Error('The worker handoff could not be saved')
  }

  async conflicts(sessionId: string, keySuffix?: string): Promise<void> {
    const record = this.records()?.get(sessionId)
    const state = record?.worktreeLifecycle
    const entries = state?.syncConflictSet?.entries.filter((entry) => entry.state !== 'settled') ?? []
    if (record == null || state?.step !== 'worker-resolving' || entries.length === 0) return
    const key = keySuffix === undefined
      ? `conflicts:${state.actionId}:${state.syncConflictSet!.readAt}`
      : `conflicts:${state.actionId}:${state.syncConflictSet!.readAt}:${keySuffix}`
    await this.enqueue(sessionId, key, this.conflictBrief(record))
  }

  /** The first line stays a sentence: the idle gate quotes it as the reason the worker is not idle. */
  async checksFailed(sessionId: string, at: number, logPath: string): Promise<void> {
    const record = this.records()?.get(sessionId)
    if (record == null) return
    await this.enqueue(sessionId, `checks:${at}`, [
      'Checks failed. Repair the worktree, then propose it again.',
      `Full retained log: ${logPath}`,
      `Propose it again with: ${this.lineOrWords(record, WorkerHandoffs.commandsConst.propose)} MESSAGE_FILE`,
      'MESSAGE_FILE is a file that holds your commit message.',
    ].join('\n'))
  }

  /**
   * A Finish review opened without a message for these repositories, so the live worker writes one,
   * once per action. Nothing asked it before, and in Mirabia 113 the person pasted the text by hand
   * (2026-10-30). The line stops applying once the review is approved, so it never holds the idle gate.
   */
  async messageWanted(sessionId: string, repositories: readonly Pick<WorktreeRepositoryReview, 'root' | 'repositoryName' | 'expectedPrefix'>[]): Promise<void> {
    const record = this.records()?.get(sessionId)
    const state = record?.worktreeLifecycle
    const root = record?.worktree?.worktreePath
    if (record == null || record.life !== 'live' || state?.step !== 'reviewing' || state.actionId === undefined || root === undefined || repositories.length === 0) return
    await this.enqueue(sessionId, `message:${state.actionId}`, [
      'Finish waits for your commit message. Write it, then propose it.',
      `Propose it with: ${this.lineOrWords(record, WorkerHandoffs.commandsConst.propose)} MESSAGE_FILE`,
      'MESSAGE_FILE is a file that holds your commit message.',
      ...repositories.map((repository) => {
        const directory = relative(root, repository.root).replace(/\\/g, '/')
        return directory === '' ? `${repository.repositoryName}: start the message with ${repository.expectedPrefix}`
          : `${repository.repositoryName} (external ${JSON.stringify(directory)}): start the message with ${repository.expectedPrefix} and add --directory ${JSON.stringify(directory)}`
      }),
    ].join('\n'))
  }

  async redeliver(sessionId: string): Promise<void> {
    const records = this.records()
    const record = records?.get(sessionId)
    if (record == null) return
    const resume = `resume:${record.worktreeLifecycle?.actionId}`
    const handoff = record.worktreeLifecycle?.handoff
    // The resume of an earlier action says nothing about this one, so this one gets its own.
    if (handoff === undefined || handoff.key.startsWith('resume:') && handoff.key !== resume) {
      await this.enqueue(sessionId, resume, ['Continue the interrupted worktree task in this conversation.',
        `Read its current step with: ${this.lineOrWords(record, WorkerHandoffs.commandsConst.worktree)}`].join('\n'))
      return
    }
    await records!.update(sessionId, (latest) => {
      const state = latest.worktreeLifecycle
      const handoff = state?.handoff
      if (state === undefined || handoff === undefined || !WorkerHandoffs.applies(latest)) return null
      // A new `at`: the resumed conversation still holds the first turn, which delivery would take as this one.
      return { ...latest, worktreeLifecycle: { ...state, handoff: { ...handoff, id: randomUUID(), at: Date.now(), state: 'pending', attempts: 0, settledAt: undefined } } }
    })
  }

  async notifyCaller(sessionId: string, text: string): Promise<void> {
    const records = this.records()
    if (records?.get(sessionId)?.worktree?.caller?.notify === undefined) return
    if (!await records.update(sessionId, (record) => record.worktreeLifecycle === undefined ? null : {
      ...record, worktreeLifecycle: { ...record.worktreeLifecycle,
        workerNotice: { id: randomUUID(), key: 'worker-liveness', text, at: Date.now(), attempts: 0, state: 'pending' } },
    })) throw new Error('The worker caller notice could not be saved')
  }

  private static applies(record: SessionRecord): boolean {
    const state = record.worktreeLifecycle
    const handoff = state?.handoff
    // A live merger holds the paths: a handoff typed into the worker later set two agents on one file.
    if (handoff?.key.startsWith('conflicts:')) return state?.step === 'worker-resolving'
      && handoff.key.startsWith(`conflicts:${state.actionId}:`)
      && state.syncConflictSet?.entries.some((entry) => entry.state !== 'settled') === true
      && (state.execution?.merger === undefined || state.execution.merger.endedAt !== undefined)
    if (handoff?.key.startsWith('checks:')) return state?.phase === 'active' && state.checks?.passed === false
      && !state.checks.overridden && handoff.key === `checks:${state.checks.at}`
    if (handoff?.key.startsWith('message:')) return state?.step === 'reviewing' && handoff.key === `message:${state.actionId}`
    // A resume left from an earlier action would hold every later Finish at its idle gate (UA1-J13-1).
    if (handoff?.key.startsWith('resume:') && handoff.key !== `resume:${state?.actionId}`) return false
    return state?.phase === 'active' || state?.phase === 'finishing' || state?.phase === 'waiting'
  }

  private conflictBrief(record: SessionRecord): string {
    const state = record.worktreeLifecycle
    const set = state?.syncConflictSet
    const entries = set?.entries.filter((entry) => entry.state !== 'settled') ?? []
    const listing = this.cli(record, WorkerHandoffs.commandsConst.conflicts)
    return [
      `${entries.length + (set?.more ?? 0)} conflicts wait for the worker in ${record.worktree?.worktreePath}.`,
      'Decide and settle every conflict below. Edit the working files so both sides survive wherever they can, then settle each path with one listed Jamat CLI option. '
        + 'Every listed option is yours, keep-mine and take-incoming too: Jamat saved both sides first, and the person reviews the result before the commit. Do not run svn writes.',
      ...entries.flatMap((entry) => {
        const saved = entry.saved ?? state?.conflictMemory?.paths.find((path) => path.path === entry.path)?.saved
        return [`Path: ${JSON.stringify(entry.path)}; saved copies: ${saved ?? `see ${listing}`}`,
          ...entry.options.map((option) =>
            this.cli(record, WorkerHandoffs.settlementArgsOf(entry.path, option,
              set?.entries.some((other) => other !== entry && other.path === entry.path) ? entry.kind : undefined)))]
      }),
      ...(set?.more ? [`The retained list is incomplete; read it before proceeding: ${listing}`] : []),
      // One call for the whole set: 12 calls cost Mirabia 133 47 s of gaps (F13).
      ...entries.length > 1 && entries.every((entry) => entry.options.includes('merged'))
        ? [`Once every file holds both sides, settle them all in one call: ${this.cli(record, [...WorkerHandoffs.commandsConst.settle, '--all', '--option', 'merged'])}`]
        : [],
    ].join('\n')
  }

  /** The runnable line, or its words and why this client cannot name its CLI: a resume or a check verdict must still reach the worker. */
  private lineOrWords(record: SessionRecord, args: readonly string[]): string {
    try { return this.cli(record, args) }
    catch (error) { return `jamat-v3 ${args.join(' ')} (this client could not name its Jamat CLI: ${ErrorText.of(error)})` }
  }

  /** `kind` only where the path holds another conflict (a text and a property conflict on one file). */
  static settlementArgsOf(path: string, option: string, kind?: string): string[] {
    return [...WorkerHandoffs.commandsConst.settle, '--path', path, ...kind === undefined ? [] : ['--kind', kind], '--option', option]
  }

  /** The line each handoff command starts with, written by `line` as the handoffs write it: what the worker's launch allows. */
  static linesOf(line: (args: readonly string[]) => string): string[] {
    return Object.values(WorkerHandoffs.commandsConst).map((args) => line(args))
  }

  /** The handoff line of this worker over the resolved `jamat-cli` tool: PowerShell for Codex on Windows, else a POSIX shell. */
  static lineFor(tool: { command: string; prefixArgs: readonly string[]; env: Readonly<Record<string, string>> },
    record: Pick<SessionRecord, 'agent'>, args: readonly string[], platform: NodeJS.Platform = process.platform): string {
    return WorkerHandoffs.lineOf(tool.command, tool.prefixArgs, args, record.agent?.agentId === 'codex' && platform === 'win32' ? 'powershell' : 'posix', tool.env)
  }

  /** One CLI command line, every word quoted for the worker's shell, its environment in front. */
  static lineOf(command: string, prefix: readonly string[], args: readonly string[], shell: 'powershell' | 'posix', env: Readonly<Record<string, string>> = {}): string {
    const powershell = shell === 'powershell'
    const quote = (value: string): string => powershell ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, `'\\''`)}'`
    const environment = Object.entries(env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid CLI environment name')
      return powershell ? `$env:${key}=${quote(value)}; ` : `${key}=${quote(value)} `
    }).join('')
    return `${environment}${powershell ? '& ' : ''}${[command, ...prefix, ...args].map(quote).join(' ')}`
  }

  private static helperHandoffApplies(
    record: SessionRecord,
    records: Pick<SessionRecordsStore, 'get'>,
  ): boolean {
    const state = record.worktreeLifecycle
    const helper = state?.waitHelper
    const handoff = helper?.handoff
    if (state === undefined || helper?.sessionId === undefined || handoff?.state !== 'pending' || helper.processed === true)
      return false
    if (handoff.key !== `wait-helper:${helper.actionId}:${helper.waitAt}`) return false
    const target = records.get(helper.sessionId)
    if (target === null || (target.life !== 'live' && target.life !== 'starting')) return false
    if (record.svnAction?.kind === 'update-main')
      return record.svnAction.actionId === helper.actionId && record.svnAction.needs?.at === helper.waitAt
    return state.phase === 'waiting' && state.actionId === helper.actionId && state.wait?.at === helper.waitAt
  }

  pending(): PendingNotify[] {
    const records = this.records()
    if (records === null) return []
    return records.list().flatMap((record) => {
      const handoff = record.worktreeLifecycle?.handoff
      const caller = record.worktree?.caller?.notify
      const notice = record.worktreeLifecycle?.workerNotice
      const helper = record.worktreeLifecycle?.waitHelper
      const helperHandoff = helper?.handoff
      return [
        ...handoff?.state === 'pending' && WorkerHandoffs.applies(record) ? [{ ...handoff, sessionId: record.sessionId }] : [],
        ...notice?.state === 'pending' && caller !== undefined ? [{ ...notice, sessionId: caller.sessionId, text: caller.text }] : [],
        ...helperHandoff?.state === 'pending' && helper?.sessionId !== undefined && WorkerHandoffs.helperHandoffApplies(record, records)
          ? [{ ...helperHandoff, sessionId: helper.sessionId }] : [],
      ]
    })
  }

  async note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', at: number): Promise<void> {
    const records = this.records()
    if (records === null) return
    const settle = (handoff: WorkerHandoff): WorkerHandoff => {
      if (state === 'attempted') return { ...handoff, attempts: handoff.attempts + 1 }
      else if (state === 'delivered' || state === 'expired') return { ...handoff, state, settledAt: at }
      else throw new Error(`Unknown handoff state: ${JSON.stringify(state satisfies never)}`)
    }
    for (const record of records.list()) {
      for (const field of ['handoff', 'workerNotice'] as const) {
        const id = record.worktreeLifecycle?.[field]?.id
        if (id === undefined || !ids.includes(id)) continue
        await records.update(record.sessionId, (latest) => {
          const lifecycle = latest.worktreeLifecycle
          const handoff = lifecycle?.[field]
          if (lifecycle === undefined || handoff?.id !== id || handoff.state !== 'pending') return null
          return { ...latest, worktreeLifecycle: { ...lifecycle, [field]: settle(handoff) } }
        })
      }
      const helperHandoffId = record.worktreeLifecycle?.waitHelper?.handoff?.id
      if (helperHandoffId !== undefined && ids.includes(helperHandoffId)) {
        await records.update(record.sessionId, (latest) => {
          const lifecycle = latest.worktreeLifecycle
          const helper = lifecycle?.waitHelper
          const handoff = helper?.handoff
          if (lifecycle === undefined || helper === undefined || handoff?.id !== helperHandoffId || handoff.state !== 'pending') return null
          return { ...latest, worktreeLifecycle: { ...lifecycle, waitHelper: { ...helper, handoff: settle(handoff) } } }
        })
      }
    }
  }
}

import { existsSync } from 'node:fs'
import { readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrorText } from '../../shared/errorText'
import { AgentTaskStates } from '../agentTaskStates'
import type { AgentTaskAnswerBy, AgentTaskDecision, AgentTaskOutcome, AgentTaskPending, AgentTaskSpec, AgentTaskState } from '../agentTasksApi.types'

/** One task on disk: `<directory>/<taskId>/task.json`, beside its `events.jsonl`. */
export interface AgentTaskRecord {
  schemaVersion: 1
  taskId: string
  spec: AgentTaskSpec
  /** The task-bound token of `jamat-mcp`; the file is owner-only machine state. */
  token: string
  state: AgentTaskState
  nativeSessionId: string | null
  cliVersion: string | null
  createdAt: number
  updatedAt: number
  endedAt: number | null
  pending: AgentTaskPending[]
  decisions: AgentTaskDecision[]
  outcome: AgentTaskOutcome | null
  /** Who answered each request, so a late answer is told who was first. */
  answered: Record<string, AgentTaskAnswerBy>
}

export interface AgentTaskStoreLoad {
  records: AgentTaskRecord[]
  /** Live records that became `interrupted`: no driver survives the process that started it. */
  interrupted: string[]
  removed: number
}

/**
 * The record store of the tasks (D7). Every change of a task is one atomic write of its record, in
 * order per task. At load a live record becomes `interrupted` with its pending texts, ended records
 * older than 30 days go with their events, an unreadable record is moved aside and a record of an
 * unknown version is left unread; each of these is reported and the rest load.
 */
export class AgentTaskStore {
  static readonly schemaVersionConst = 1
  static readonly keepMillisecondsConst = 30 * 86_400_000
  static readonly taskFileNameConst = 'task.json'
  static readonly eventsFileNameConst = 'events.jsonl'
  private readonly directory: string
  private readonly report: (message: string) => void
  private readonly now: () => number
  private readonly writes: Map<string, Promise<void>>

  constructor(directory: string, report: (message: string) => void, now: () => number = Date.now) {
    this.directory = directory
    this.report = report
    this.now = now
    this.writes = new Map()
  }

  /** The task's own folder: its record, its events and the files a launch of its terminal keeps. */
  directoryOf(taskId: string): string {
    return join(this.directory, taskId)
  }

  eventsFileOf(taskId: string): string {
    return join(this.directoryOf(taskId), AgentTaskStore.eventsFileNameConst)
  }

  async load(): Promise<AgentTaskStoreLoad> {
    const loaded: AgentTaskStoreLoad = { records: [], interrupted: [], removed: 0 }
    let names: string[]
    try {
      names = (await readdir(this.directory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loaded
      throw error
    }
    for (const taskId of names.sort()) {
      const record = await this.read(taskId)
      if (record === null) continue
      if (record.endedAt !== null && !AgentTaskStates.live(record.state) && this.now() - record.endedAt > AgentTaskStore.keepMillisecondsConst) {
        await rm(join(this.directory, taskId), { recursive: true, force: true })
        loaded.removed += 1
        continue
      }
      if (AgentTaskStates.live(record.state)) {
        const at = this.now()
        Object.assign(record, { state: 'interrupted', outcome: { kind: 'interrupted' }, endedAt: at, updatedAt: at })
        await this.write(record)
        loaded.interrupted.push(taskId)
      }
      loaded.records.push(record)
    }
    return loaded
  }

  /** Queued behind the previous write of the same task, so the newest state is the last on disk. */
  write(record: AgentTaskRecord): Promise<void> {
    const snapshot = JSON.stringify(record, null, 2)
    const directory = join(this.directory, record.taskId)
    const previous = this.writes.get(record.taskId) ?? Promise.resolve()
    const next = previous.then(async () => {
      await AtomicJsonFile.ensureDirectoryAsync(directory)
      await AtomicJsonFile.writeTextAsync(join(directory, AgentTaskStore.taskFileNameConst), snapshot)
    }).catch((error: unknown) => this.report(`Agent task ${record.taskId}: its record could not be written: ${ErrorText.of(error)}`))
    this.writes.set(record.taskId, next)
    void next.then(() => { if (this.writes.get(record.taskId) === next) this.writes.delete(record.taskId) })
    return next
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writes.values()])
  }

  private async read(taskId: string): Promise<AgentTaskRecord | null> {
    const file = join(this.directory, taskId, AgentTaskStore.taskFileNameConst)
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.report(`Agent task ${taskId}: its record could not be read: ${ErrorText.of(error)}`)
      return null
    }
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch (error) {
      return this.moveAside(file, `is unreadable (${ErrorText.of(error)})`)
    }
    if (typeof value === 'object' && value !== null && 'schemaVersion' in value && value.schemaVersion !== AgentTaskStore.schemaVersionConst) {
      this.report(`Agent task ${taskId}: its record has schemaVersion ${JSON.stringify(value.schemaVersion)}, which this build cannot read; it is left as it is`)
      return null
    }
    const problem = AgentTaskStore.shapeProblem(value, taskId)
    return problem === null ? value as AgentTaskRecord : this.moveAside(file, problem)
  }

  private async moveAside(file: string, why: string): Promise<null> {
    const stamp = new Date(this.now()).toISOString().slice(0, 10)
    let aside = `${file}.damaged-${stamp}`
    for (let suffix = 2; existsSync(aside); suffix += 1) aside = `${file}.damaged-${stamp}-${suffix}`
    try {
      await rename(file, aside)
      this.report(`The agent task record ${file} ${why}; it is kept as ${aside}`)
    } catch (error) {
      this.report(`The agent task record ${file} ${why}, and moving it aside failed: ${ErrorText.of(error)}`)
    }
    return null
  }

  private static shapeProblem(value: unknown, taskId: string): string | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'is not an object'
    const record = value as Partial<AgentTaskRecord>
    if (record.taskId !== taskId) return `names task ${JSON.stringify(record.taskId)}, not its folder ${taskId}`
    if (typeof record.spec !== 'object' || record.spec === null || typeof record.token !== 'string') return 'has no spec or token'
    if (typeof record.state !== 'string' || !AgentTaskStore.knownState(record.state)) return `has an unknown state ${JSON.stringify(record.state)}`
    if (!Array.isArray(record.pending) || !Array.isArray(record.decisions) || typeof record.answered !== 'object' || record.answered === null)
      return 'has no pending, decisions or answers'
    if (typeof record.createdAt !== 'number' || typeof record.updatedAt !== 'number') return 'has no times'
    return null
  }

  private static knownState(state: string): state is AgentTaskState {
    return AgentTaskStates.live(state as AgentTaskState)
      || ['completed', 'result-invalid', 'failed', 'cancelled', 'handed-off', 'interrupted'].includes(state)
  }
}

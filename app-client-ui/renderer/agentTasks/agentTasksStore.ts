import type { AgentTaskInfo } from "../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type { RemoteControlStepResult } from "../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { IpcResult } from "../../shared/appClientUiIpc"
import { AppClientUiReport } from "../../shared/appClientUiReport"
import { AppControl } from "../ipc/appControl"
import { IpcSnapshotReader } from "../ipc/ipcSnapshotReader"

export interface AgentTasksPorts {
  list: () => Promise<IpcResult<RemoteControlStepResult<{ tasks: AgentTaskInfo[] }>>>
  /** The payload-free `agentTasks:changed`; the returned function unsubscribes. */
  subscribe: (changed: () => void) => () => void
  reportError: (message: string) => void
}

/**
 * This computer's agent tasks by parent session, read on the push `agentTasks:changed` through
 * `IpcSnapshotReader` (coalesced, single flight). It holds the library's infos only; the sessions
 * tree decides which become rows (D18). One start is shared by every reader.
 */
export class AgentTasksStore
{
  private static readonly emptyConst: ReadonlyMap<string, readonly AgentTaskInfo[]> = new Map()
  private readonly reader: IpcSnapshotReader<{ tasks: AgentTaskInfo[] }>
  private readonly subscribers: Set<() => void>
  private byParent: ReadonlyMap<string, readonly AgentTaskInfo[]>
  private starts: number
  private stop: (() => void) | null

  constructor(ports: AgentTasksPorts)
  {
    this.subscribers = new Set()
    this.byParent = AgentTasksStore.emptyConst
    this.starts = 0
    this.stop = null
    this.reader = new IpcSnapshotReader<{ tasks: AgentTaskInfo[] }>(
      { subject: "the agent tasks", read: () => AgentTasksStore.unwrap(ports.list()), subscribe: ports.subscribe, reportError: ports.reportError },
      (value) => this.apply(value.tasks),
      () => undefined,
    )
  }

  static windowPorts(): AgentTasksPorts
  {
    return {
      list: () => AppControl.call("agentTasks.list", {}),
      subscribe: (changed) => window.appClient.onAgentTasksChanged(changed),
      reportError: (message) => AppClientUiReport.error(message),
    }
  }

  /** The tasks of each parent session, newest first as the operation lists them; parentless tasks are omitted. */
  static byParentOf(tasks: readonly AgentTaskInfo[]): ReadonlyMap<string, readonly AgentTaskInfo[]>
  {
    const byParent = new Map<string, AgentTaskInfo[]>()
    for (const task of tasks)
    {
      if (task.parentSessionId === null) continue
      const list = byParent.get(task.parentSessionId)
      if (list === undefined) byParent.set(task.parentSessionId, [task])
      else list.push(task)
    }
    return byParent
  }

  start(): () => void
  {
    this.starts += 1
    this.stop ??= this.reader.start()
    let stopped = false
    return () =>
    {
      if (stopped) return
      stopped = true
      this.starts -= 1
      if (this.starts > 0) return
      this.stop?.()
      this.stop = null
    }
  }

  subscribe(changed: () => void): () => void
  {
    this.subscribers.add(changed)
    return () => { this.subscribers.delete(changed) }
  }

  current(): ReadonlyMap<string, readonly AgentTaskInfo[]>
  {
    return this.byParent
  }

  private apply(tasks: readonly AgentTaskInfo[]): void
  {
    const grouped = tasks.length === 0 ? AgentTasksStore.emptyConst : AgentTasksStore.byParentOf(tasks)
    this.byParent = grouped.size === 0 ? AgentTasksStore.emptyConst : grouped
    for (const changed of this.subscribers) changed()
  }

  private static async unwrap(answer: Promise<IpcResult<RemoteControlStepResult<{ tasks: AgentTaskInfo[] }>>>): Promise<IpcResult<{ tasks: AgentTaskInfo[] }>>
  {
    const read = await answer
    if (!read.ok) return read
    return read.value.ok ? { ok: true, value: read.value.value } : { ok: false, error: read.value.error.detail }
  }
}

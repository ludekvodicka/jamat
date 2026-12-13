import { useEffect, useMemo, useSyncExternalStore } from "react"

import type { AgentTaskAction, AgentTaskEvent, AgentTaskInfo, AgentTaskState } from "../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type { RemoteControlOptionalOperation, RemoteControlStepResult } from "../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { IpcResult } from "../../shared/appClientUiIpc"
import { AppClientUiReport } from "../../shared/appClientUiReport"
import { ErrorText } from "../../shared/errorText"
import { AppControl } from "../ipc/appControl"
import { IpcSnapshotReader } from "../ipc/ipcSnapshotReader"

type AgentTaskReply<T> = Promise<IpcResult<RemoteControlStepResult<T>>>
export type AgentTaskPage = { info: AgentTaskInfo; events: AgentTaskEvent[] }

/**
 * The way to one computer's agent tasks. A command the target does not take is left out, and the
 * pane offers it nowhere: a peer grants only the operations it lists (D17), never Continue or Override.
 */
export interface AgentTaskPanePorts {
  read: (request: { taskId: string; afterSeq: number }) => AgentTaskReply<AgentTaskPage>
  answer?: (request: { taskId: string; requestId: string; text: string }) => AgentTaskReply<{ state: AgentTaskState }>
  permission?: (request: { taskId: string; requestId: string; allow: boolean }) => AgentTaskReply<{ state: AgentTaskState }>
  cancel?: (request: { taskId: string }) => AgentTaskReply<{ state: AgentTaskState }>
  /** The window's call: the orchestrator shows the terminal's tab once it runs. */
  openInTerminal?: (request: { taskId: string }) => AgentTaskReply<{ sessionId: string }>
  /** A peer's terminal runs on the peer: this window shows it once Open in terminal answered its session. */
  showTerminal?: (sessionId: string, title: string) => void
  continue?: (request: { taskId: string }) => AgentTaskReply<{ state: AgentTaskState }>
  /** The window's own: an option one decision names instead of the agent's choice (D16). */
  override?: (request: { taskId: string; decisionId: string; option: string }) => AgentTaskReply<{ decisionId: string }>
  /** What says a task changed: the payload-free `agentTasks:changed`, or a peer's snapshot; the returned function unsubscribes. */
  subscribe: (changed: () => void) => () => void
  reportError: (message: string) => void
}

export interface AgentTaskPaneView {
  info: AgentTaskInfo | null
  events: readonly AgentTaskEvent[]
  /** `info.actions` this target takes: what row and pane offer. */
  actions: readonly AgentTaskAction[]
  /** A read or a command that failed, said in the pane. */
  error: string | null
}

export function useAgentTaskPane(taskId: string, ports: AgentTaskPanePorts, visible: boolean): { view: AgentTaskPaneView; store: AgentTaskPaneStore }
{
  const store = useMemo(() => new AgentTaskPaneStore(taskId, ports), [taskId, ports])
  const view = useSyncExternalStore((changed) => store.subscribe(changed), () => store.current())
  useEffect(() => store.start(), [store])
  useEffect(() => store.setVisible(visible), [store, visible])
  return { view, store }
}

/**
 * One agent task as its pane draws it: the info and every event read so far. The push says only
 * that a task changed state, so it is read again through `IpcSnapshotReader` (coalesced, single
 * flight); text arrives without a push, so a live task is also read every 2 s while the pane shows.
 */
export class AgentTaskPaneStore
{
  static readonly refreshMillisecondsConst = 2_000
  /** The operation answers at most 256 events per read; a longer gap is read in pages, up to this many. */
  static readonly pagesPerReadConst = 20
  static readonly pageSizeConst = 256

  private readonly taskId: string
  private readonly ports: AgentTaskPanePorts
  private readonly reader: IpcSnapshotReader<AgentTaskPage>
  private readonly subscribers: Set<() => void>
  private view: AgentTaskPaneView
  /** The last command's refusal stays until the next command; a later read does not clear it (D14: a hand-off that failed says why). */
  private commandError: string | null
  private lastSeq: number
  private visible: boolean
  private timer: ReturnType<typeof setInterval> | null

  constructor(taskId: string, ports: AgentTaskPanePorts)
  {
    this.taskId = taskId
    this.ports = ports
    this.subscribers = new Set()
    this.view = { info: null, events: [], actions: [], error: null }
    this.commandError = null
    this.lastSeq = 0
    this.visible = false
    this.timer = null
    this.reader = new IpcSnapshotReader<AgentTaskPage>(
      { subject: "the agent task", read: () => this.readPages(), subscribe: ports.subscribe, reportError: ports.reportError },
      (page) => this.apply(page),
      (error) => this.publish({ ...this.view, error }),
    )
  }

  /** The window's own way to the operations. */
  static windowPorts(): AgentTaskPanePorts
  {
    return {
      read: (request) => AppControl.call("agentTasks.read", request),
      answer: (request) => AppControl.call("agentTasks.answer", request),
      permission: (request) => AppControl.call("agentTasks.permission", request),
      cancel: (request) => AppControl.call("agentTasks.cancel", request),
      openInTerminal: (request) => AppControl.call("agentTasks.openInTerminal", request),
      continue: (request) => AppControl.call("agentTasks.continue", request),
      override: (request) => AppControl.call("agentTasks.override", request),
      subscribe: (changed) => window.appClient.onAgentTasksChanged(changed),
      reportError: (message) => AppClientUiReport.error(message),
    }
  }

  /**
   * A peer's tasks through the gateway's channels: each command only when the peer lists its
   * operation (bare names in `optionalOperations`, V7). Continue and Override stay on the computer
   * that runs the task. A peer pushes no task change, so its snapshot change stands for one.
   */
  static peerPorts(remoteEndpointId: string, operations: readonly RemoteControlOptionalOperation[],
    subscribe: (changed: () => void) => () => void): AgentTaskPanePorts
  {
    const remote = window.appClient.remote
    const offers = (operation: RemoteControlOptionalOperation): boolean => operations.includes(operation)
    return {
      read: (request) => remote.readAgentTask(remoteEndpointId, request),
      ...offers("agentTasks.answer") ? { answer: (request) => remote.answerAgentTask(remoteEndpointId, request) } : {},
      ...offers("agentTasks.permission") ? { permission: (request) => remote.permitAgentTask(remoteEndpointId, request) } : {},
      ...offers("agentTasks.cancel") ? { cancel: (request) => remote.cancelAgentTask(remoteEndpointId, request) } : {},
      ...offers("agentTasks.openInTerminal") ? { openInTerminal: (request) => remote.openAgentTaskInTerminal(remoteEndpointId, request) } : {},
      subscribe,
      reportError: (message) => AppClientUiReport.error(message),
    }
  }

  /** The actions of `info` that these ports can send. */
  static actionsOf(info: AgentTaskInfo, ports: AgentTaskPanePorts): readonly AgentTaskAction[]
  {
    return info.actions.filter((action) =>
    {
      switch (action)
      {
        case "answer": return ports.answer !== undefined
        case "permission": return ports.permission !== undefined
        case "cancel": return ports.cancel !== undefined
        case "open-in-terminal": return ports.openInTerminal !== undefined
        case "continue": return ports.continue !== undefined
        case "override": return ports.override !== undefined
        default: throw new Error(`Unknown agent task action: ${JSON.stringify(action satisfies never)}`)
      }
    })
  }

  subscribe(changed: () => void): () => void
  {
    this.subscribers.add(changed)
    return () => { this.subscribers.delete(changed) }
  }

  current(): AgentTaskPaneView
  {
    return this.view
  }

  start(): () => void
  {
    const stop = this.reader.start()
    return () =>
    {
      stop()
      this.clearTimer()
    }
  }

  setVisible(visible: boolean): void
  {
    this.visible = visible
    this.schedule()
  }

  answer(requestId: string, text: string): Promise<void>
  {
    return this.command(this.ports.answer, (answer) => answer({ taskId: this.taskId, requestId, text }))
  }

  permission(requestId: string, allow: boolean): Promise<void>
  {
    return this.command(this.ports.permission, (permission) => permission({ taskId: this.taskId, requestId, allow }))
  }

  cancel(): Promise<void>
  {
    return this.command(this.ports.cancel, (cancel) => cancel({ taskId: this.taskId }))
  }

  openInTerminal(): Promise<void>
  {
    const title = this.view.info?.title ?? "Agent task"
    return this.command(this.ports.openInTerminal, (open) => open({ taskId: this.taskId }),
      (opened) => this.ports.showTerminal?.(opened.sessionId, title))
  }

  continue(): Promise<void>
  {
    return this.command(this.ports.continue, (send) => send({ taskId: this.taskId }))
  }

  override(decisionId: string, option: string): Promise<void>
  {
    return this.command(this.ports.override, (override) => override({ taskId: this.taskId, decisionId, option }))
  }

  /** A command the ports leave out is never offered, so a press of one is a caller's fault. */
  private async command<P, T>(port: P | undefined, send: (port: P) => AgentTaskReply<T>, done?: (value: T) => void): Promise<void>
  {
    if (port === undefined) throw new Error(`Agent task ${this.taskId}: this target takes no such command`)
    let refusal: string | null
    try
    {
      const answer = await send(port)
      refusal = !answer.ok ? answer.error : answer.value.ok ? null : answer.value.error.detail
      if (answer.ok && answer.value.ok) done?.(answer.value.value)
    }
    catch (thrown)
    {
      refusal = ErrorText.of(thrown)
    }
    this.commandError = refusal
    this.publish({ ...this.view, error: refusal })
    this.reader.refresh()
  }

  private async readPages(): Promise<IpcResult<AgentTaskPage>>
  {
    let afterSeq = this.lastSeq
    let info: AgentTaskInfo | null = null
    const events: AgentTaskEvent[] = []
    for (let page = 0; page < AgentTaskPaneStore.pagesPerReadConst; page += 1)
    {
      const answer = await this.ports.read({ taskId: this.taskId, afterSeq })
      if (!answer.ok) return answer
      if (!answer.value.ok) return { ok: false, error: answer.value.error.detail }
      info = answer.value.value.info
      events.push(...answer.value.value.events)
      if (answer.value.value.events.length < AgentTaskPaneStore.pageSizeConst) break
      afterSeq = answer.value.value.events.at(-1)!.seq
    }
    return { ok: true, value: { info: info!, events } }
  }

  private apply(page: AgentTaskPage): void
  {
    const fresh = page.events.filter((event) => event.seq > this.lastSeq)
    if (fresh.length > 0) this.lastSeq = fresh.at(-1)!.seq
    this.publish({ info: page.info, events: fresh.length === 0 ? this.view.events : [...this.view.events, ...fresh],
      actions: AgentTaskPaneStore.actionsOf(page.info, this.ports), error: this.commandError })
    this.schedule()
  }

  private publish(view: AgentTaskPaneView): void
  {
    this.view = view
    for (const changed of this.subscribers) changed()
  }

  /** Only while the task is live and its pane shows; an ended task answers every later push alone. */
  private schedule(): void
  {
    const live = this.view.info !== null && this.view.info.endedAt === null
    if (this.visible && live && this.timer === null)
      this.timer = setInterval(() => this.reader.refresh(), AgentTaskPaneStore.refreshMillisecondsConst)
    else if (!(this.visible && live)) this.clearTimer()
  }

  private clearTimer(): void
  {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }
}
